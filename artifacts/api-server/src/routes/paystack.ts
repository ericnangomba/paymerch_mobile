import { randomUUID } from "node:crypto";
import { Router } from "express";
import { and, eq, sql } from "drizzle-orm";
import { ledgerEntriesTable, walletsTable } from "@workspace/db/schema";
import { consumeReauthToken, randsToCents, type DbResolver } from "../lib/store";
import { fixedWindowLimiter } from "../lib/limiter";
import { currentUser, requireAuth } from "../lib/session";
import { buildWalletState } from "./wallet";

// Paystack TEST-mode top-up. The wallet is credited only after the server
// asks Paystack whether the payment succeeded. A live key (sk_live_...) is
// refused on purpose: the pilot only ever uses Paystack test money.
const PAYSTACK_API = "https://api.paystack.co";
const REFERENCE_PREFIX = "pm_";
const MAX_TOPUP_RANDS = 5000;

function testKey(): string | null {
  const key = (process.env.PAYSTACK_SECRET_KEY ?? "").trim();
  return key.startsWith("sk_test_") ? key : null;
}

function publicUrl(): string {
  return (process.env.PAYMERCH_PUBLIC_URL ?? "https://paymerchmobpament.netlify.app").replace(/\/+$/, "");
}

async function paystack(path: string, key: string, init?: { method: string; body: unknown }) {
  const res = await fetch(`${PAYSTACK_API}${path}`, {
    method: init?.method ?? "GET",
    headers: {
      authorization: `Bearer ${key}`,
      ...(init ? { "content-type": "application/json" } : {}),
    },
    body: init ? JSON.stringify(init.body) : undefined,
  });
  const json = (await res.json().catch(() => null)) as any;
  return { ok: res.ok && json?.status === true, json };
}

export function createPaystackRouter(resolveDb: DbResolver): Router {
  const router = Router();

  router.use(
    "/wallet/paystack",
    fixedWindowLimiter({
      windowMs: 5 * 60 * 1000,
      max: Number(process.env.PAYMERCH_WALLET_RATE_MAX ?? 60),
      message: "Too many requests. Please wait a few minutes and try again.",
    }),
  );

  router.get("/wallet/paystack/status", (_req, res) => {
    res.json({ enabled: testKey() !== null, mode: "test" });
  });

  router.post("/wallet/paystack/start", requireAuth(resolveDb), async (req, res, next) => {
    try {
      const key = testKey();
      if (!key) {
        res.status(503).json({ message: "Paystack test checkout is not switched on" });
        return;
      }
      const amount = Number(req.body?.amount);
      const cents = randsToCents(amount);
      if (cents === null || cents < 100 || cents > MAX_TOPUP_RANDS * 100) {
        res.status(400).json({ message: `Enter an amount from R1 to R${MAX_TOPUP_RANDS}` });
        return;
      }
      const db = await resolveDb();
      const user = currentUser(res);
      const reauth = await consumeReauthToken(db, user.id, "top-up", String(req.body?.reauthToken ?? ""));
      if (!reauth) {
        res.status(403).json({ message: "PIN confirmation required for this action" });
        return;
      }
      const reference = `${REFERENCE_PREFIX}${randomUUID().replace(/-/g, "")}`;
      const init = await paystack("/transaction/initialize", key, {
        method: "POST",
        body: {
          email: `pilot-${user.id}@example.com`,
          amount: cents,
          currency: "ZAR",
          reference,
          callback_url: `${publicUrl()}/?paystack=1`,
          metadata: { userId: user.id, purpose: "paymerch-test-top-up" },
        },
      });
      const url = init.json?.data?.authorization_url;
      if (!init.ok || typeof url !== "string") {
        res.status(502).json({ message: "Paystack did not start the payment. Try again." });
        return;
      }
      res.json({ authorizationUrl: url, reference });
    } catch (err) {
      next(err);
    }
  });

  router.post("/wallet/paystack/verify", requireAuth(resolveDb), async (req, res, next) => {
    try {
      const key = testKey();
      const reference = String(req.body?.reference ?? "");
      if (!key || !/^pm_[a-f0-9]{32}$/.test(reference)) {
        res.status(400).json({ message: "Invalid payment reference" });
        return;
      }
      const db = await resolveDb();
      const user = currentUser(res);
      const check = await paystack(`/transaction/verify/${reference}`, key);
      const data = check.json?.data;
      if (!check.ok || !data) {
        res.status(502).json({ message: "Could not check the payment with Paystack. Try again." });
        return;
      }
      if (data.status !== "success") {
        res.json({ result: data.status === "abandoned" || data.status === "failed" ? "FAILED" : "PENDING" });
        return;
      }
      const cents = Number(data.amount);
      if (
        data.reference !== reference ||
        data.currency !== "ZAR" ||
        !Number.isInteger(cents) ||
        cents <= 0 ||
        data.metadata?.userId !== user.id
      ) {
        res.status(400).json({ message: "This payment does not belong to this wallet" });
        return;
      }
      const credited = await db.transaction(async (tx) => {
        await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${reference}))`);
        const existing = await tx
          .select({ id: ledgerEntriesTable.id })
          .from(ledgerEntriesTable)
          .where(and(eq(ledgerEntriesTable.userId, user.id), eq(ledgerEntriesTable.reference, reference)))
          .limit(1);
        if (existing.length > 0) return false;
        const target =
          user.accountType === "business"
            ? await tx
                .update(walletsTable)
                .set({ merchantBalanceCents: sql`${walletsTable.merchantBalanceCents} + ${cents}` })
                .where(eq(walletsTable.userId, user.id))
                .returning()
            : await tx
                .update(walletsTable)
                .set({ buyerBalanceCents: sql`${walletsTable.buyerBalanceCents} + ${cents}` })
                .where(eq(walletsTable.userId, user.id))
                .returning();
        if (target.length === 0) return false;
        await tx.insert(ledgerEntriesTable).values({
          userId: user.id,
          kind: "TOP_UP",
          title: "Wallet top-up",
          subtitle: "Paystack test payment · no real money",
          amountCents: cents,
          reference,
        });
        return true;
      });
      res.json({ result: credited ? "CREDITED" : "ALREADY_CREDITED", wallet: await buildWalletState(db, user.id) });
    } catch (err) {
      next(err);
    }
  });

  return router;
}
