import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { ALICE, BOB, apiFor, createTestDb, registerUser, startServer, type Api, type RunningServer } from "./helpers";

// Paystack test-mode top-up: Paystack's API is faked, nothing leaves the machine.
let server: RunningServer;
let api: Api;
const realFetch = globalThis.fetch;
let verifyData: any = null;
let lastInit: any = null;

before(async () => {
  process.env.PAYSTACK_SECRET_KEY = "sk_test_fake";
  globalThis.fetch = (async (input: any, init?: any) => {
    const url = String(input?.url ?? input);
    if (url.startsWith("https://api.paystack.co/transaction/initialize")) {
      lastInit = JSON.parse(init.body);
      return new Response(JSON.stringify({ status: true, data: { authorization_url: "https://checkout.paystack.com/x", reference: lastInit.reference } }));
    }
    if (url.startsWith("https://api.paystack.co/transaction/verify/")) {
      return new Response(JSON.stringify({ status: true, data: verifyData }));
    }
    return realFetch(input, init);
  }) as typeof fetch;
  server = await startServer(await createTestDb());
  api = apiFor(server.url);
});

after(async () => {
  globalThis.fetch = realFetch;
  delete process.env.PAYSTACK_SECRET_KEY;
  await server.close();
});

async function reauth(token: string, pin: string) {
  const res = await api.post("/auth/verify-pin", { pin, action: "top-up" }, token);
  return ((await res.json()) as any).reauthToken as string;
}

test("status reports enabled only with a test key", async () => {
  const body = (await (await api.get("/wallet/paystack/status")).json()) as any;
  assert.equal(body.enabled, true);
  process.env.PAYSTACK_SECRET_KEY = "sk_live_nope";
  assert.equal(((await (await api.get("/wallet/paystack/status")).json()) as any).enabled, false);
  process.env.PAYSTACK_SECRET_KEY = "sk_test_fake";
});

test("credits once after Paystack confirms, never twice, never for another user", async () => {
  const alice = await registerUser(api, ALICE);
  const bob = await registerUser(api, BOB);
  const start = await api.post("/wallet/paystack/start", { amount: 100, reauthToken: await reauth(alice.token!, ALICE.pin) }, alice.token);
  assert.equal(start.status, 200);
  const { reference } = (await start.json()) as any;
  assert.equal(lastInit.amount, 10000);
  assert.equal(lastInit.currency, "ZAR");
  const before = ((await (await api.get("/wallet", alice.token)).json()) as any).buyerBalance;

  verifyData = { status: "abandoned", reference, amount: 10000, currency: "ZAR", metadata: { userId: lastInit.metadata.userId } };
  assert.equal(((await (await api.post("/wallet/paystack/verify", { reference }, alice.token)).json()) as any).result, "FAILED");

  verifyData = { status: "success", reference, amount: 10000, currency: "ZAR", metadata: { userId: lastInit.metadata.userId } };
  const stolen = await api.post("/wallet/paystack/verify", { reference }, bob.token);
  assert.equal(stolen.status, 400);
  const ok = (await (await api.post("/wallet/paystack/verify", { reference }, alice.token)).json()) as any;
  assert.equal(ok.result, "CREDITED");
  assert.equal(ok.wallet.buyerBalance, before + 100);
  const again = (await (await api.post("/wallet/paystack/verify", { reference }, alice.token)).json()) as any;
  assert.equal(again.result, "ALREADY_CREDITED");
  assert.equal(again.wallet.buyerBalance, before + 100);
});

test("rejects missing PIN, bad amount and wrong currency", async () => {
  const alice = await registerUser(api, { ...ALICE, phone: "0721119999" });
  assert.equal((await api.post("/wallet/paystack/start", { amount: 100, reauthToken: "bad" }, alice.token)).status, 403);
  assert.equal((await api.post("/wallet/paystack/start", { amount: 0.5, reauthToken: await reauth(alice.token!, ALICE.pin) }, alice.token)).status, 400);
  const s = (await (await api.post("/wallet/paystack/start", { amount: 50, reauthToken: await reauth(alice.token!, ALICE.pin) }, alice.token)).json()) as any;
  verifyData = { status: "success", reference: s.reference, amount: 5000, currency: "USD", metadata: { userId: lastInit.metadata.userId } };
  assert.equal((await api.post("/wallet/paystack/verify", { reference: s.reference }, alice.token)).status, 400);
});
