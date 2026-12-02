import AsyncStorage from '@react-native-async-storage/async-storage';
import React, { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Platform } from 'react-native';
import * as LocalAuthentication from 'expo-local-authentication';
import {
  cashOut as apiCashOut,
  topUp as apiTopUp,
  completePaymentRequest as apiCompletePaymentRequest,
  createPaymentRequest as apiCreatePaymentRequest,
  getPaymentRequest as apiGetPaymentRequest,
  getWallet as apiGetWallet,
  login as apiLogin,
  logout as apiLogout,
  register as apiRegister,
  setApiDemoMode,
  setAuthTokenGetter,
  setBaseUrl,
  verifyPin as apiVerifyPin,
} from '../lib/api-dispatch';
import { demoApi, DEMO_PIN } from '../lib/demo-api';
import { customFetch } from '@workspace/api-client-react';
import type { Profile as ApiProfile, WalletState } from '@workspace/api-client-react';

export type TransactionStatus = 'SUCCESS' | 'PENDING SYNC' | 'FAILED';
export type TransactionKind = 'MERCHANT_PAY' | 'VAS_ELEC' | 'VAS_AIRTIME' | 'CASH_OUT' | 'TOP_UP';
export type BusinessCategory =
  | 'Spaza shop'
  | 'Street vendor'
  | 'Carwash'
  | 'Tshisa nyama'
  | 'Street food stall'
  | 'Tomatoes & veggies'
  | 'Mini bus taxi';
export type AccountType = 'individual' | 'business';

// Balances are test money on the pilot server: cash-out is a simulated
// ledger entry, not a bank payout, and top-ups are simulated test credits,
// not real debits. Bank details captured at registration describe where a
// payout WOULD go in production; the pilot pays nothing out.
export type UserProfile = {
  accountType: AccountType;
  name: string;
  phone: string;
  businessCategory?: BusinessCategory;
  bankName?: string;
  bankAccountHolder?: string;
  bankAccountNumber?: string;
  bankAccountType?: string;
  bankBranchCode?: string;
};

export type Transaction = {
  id: string;
  reference?: string;
  kind: TransactionKind;
  title: string;
  subtitle: string;
  amount: number;
  status: TransactionStatus;
  createdAt: number;
  direction: 'in' | 'out';
};

export type PaymentRequest = {
  token: string;
  amount: number;
  expiresAt: number;
};

// Server-side view of a payment request, fetched by the merchant after
// scanning. The server is the source of truth for amount and payer; the QR
// payload alone is never trusted.
export type PaymentRequestPreview = {
  token: string;
  amount: number;
  expiresAt: number;
  payerName: string;
  status: 'OPEN' | 'COMPLETED' | 'EXPIRED';
};

export type ReauthAction = 'create-payment-request' | 'complete-payment' | 'cash-out' | 'top-up';

export type CompletePaymentResult =
  | 'SUCCESS'
  | 'INVALID_AUTH'
  | 'INVALID_REQUEST'
  | 'EXPIRED'
  | 'INSUFFICIENT_BALANCE'
  | 'ALREADY_USED'
  // The settlement call never got a server answer (network drop/timeout):
  // the payment may or may not have settled. Never shown as a failure -
  // the UI must check the request status before believing any outcome.
  | 'UNKNOWN';

// Distinguishes a wrong PIN from an unreachable server so the login screen
// can say which one happened instead of blaming the PIN for a network drop.
export type LoginOutcome = 'OK' | 'WRONG_PIN' | 'OFFLINE';

type WalletContextValue = {
  ready: boolean;
  signedIn: boolean;
  isRegistered: boolean;
  buyerBalance: number;
  merchantBalance: number;
  transactions: Transaction[];
  online: boolean;
  paymentRequest: PaymentRequest | null;
  businessCategory: BusinessCategory;
  profile: UserProfile;
  biometricAvailable: boolean;
  biometricLabel: string;
  lastSyncedAt: number | null;
  login: (pin: string) => Promise<LoginOutcome>;
  loginWithPhone: (phone: string, pin: string) => Promise<LoginOutcome>;
  biometricLogin: () => Promise<void>;
  verifyBiometrics: () => Promise<boolean>;
  registerAccount: (profile: UserProfile, pin: string) => Promise<boolean>;
  logout: () => Promise<void>;
  toggleOnline: () => void;
  syncPending: () => void;
  createPaymentRequest: (amount: number, pin: string) => Promise<PaymentRequest | null>;
  previewPaymentRequest: (token: string) => Promise<PaymentRequestPreview | null>;
  // Receipt proof: a token's status being COMPLETED only means SOME merchant
  // claimed it. Only this wallet's own ledger entry proves THIS merchant was
  // paid, so receipt checks read the authenticated wallet and match the
  // request token against its transaction references.
  verifyReceipt: (token: string, expectedAmount: number) => Promise<'RECEIVED' | 'NOT_RECEIVED' | 'UNREACHABLE'>;
  completePayment: (
    request: PaymentRequest,
    payerName: string,
    pin: string,
  ) => Promise<CompletePaymentResult>;
  vendVas: (kind: 'VAS_ELEC' | 'VAS_AIRTIME', amount: number, destination: string) => string | null;
  cashOut: (amount: number, pin: string) => Promise<boolean>;
  topUp: (amount: number, pin: string) => Promise<boolean>;
  paystackEnabled: boolean;
  paystackNotice: string;
  clearPaystackNotice: () => void;
  startPaystackTopUp: (amount: number, pin: string) => Promise<boolean>;
  setBusinessCategory: (category: BusinessCategory) => void;
  demoMode: boolean;
  demoPin: string;
  enterDemoMode: () => Promise<void>;
  exitDemoMode: () => Promise<void>;
  switchDemoProfile: () => Promise<void>;
};

const SESSION_KEY = 'paymerch-session-v2';
const PROFILE_KEY = 'paymerch-profile-v2';
const WALLET_CACHE_KEY = 'paymerch-wallet-cache-v2';
// Demo mode stores under separate keys so a demo session can never read or
// overwrite a real (pilot server) session, profile, or cached wallet.
const DEMO_SESSION_KEY = 'paymerch-demo-session-v1';
const DEMO_PROFILE_KEY = 'paymerch-demo-profile-v1';
const DEMO_WALLET_CACHE_KEY = 'paymerch-demo-wallet-cache-v1';
const SYNCED_AT_KEY = 'paymerch-wallet-synced-at-v1';
const DEMO_SYNCED_AT_KEY = 'paymerch-demo-wallet-synced-at-v1';

function storageKeys(demo: boolean): { session: string; profile: string; wallet: string; syncedAt: string } {
  return demo
    ? { session: DEMO_SESSION_KEY, profile: DEMO_PROFILE_KEY, wallet: DEMO_WALLET_CACHE_KEY, syncedAt: DEMO_SYNCED_AT_KEY }
    : { session: SESSION_KEY, profile: PROFILE_KEY, wallet: WALLET_CACHE_KEY, syncedAt: SYNCED_AT_KEY };
}

// The pilot API base URL. Set EXPO_PUBLIC_API_URL at build time (for example
// https://your-pilot-server.example.com). Empty means same-origin /api, which
// matches serving the web build and the API from one host.
const API_BASE_URL = process.env.EXPO_PUBLIC_API_URL ?? '';

setBaseUrl(API_BASE_URL || null);

const WalletContext = createContext<WalletContextValue | null>(null);

function applyWalletState(
  wallet: WalletState,
  setters: {
    setBuyerBalance: (v: number) => void;
    setMerchantBalance: (v: number) => void;
    setTransactions: (v: Transaction[]) => void;
  },
) {
  setters.setBuyerBalance(wallet.buyerBalance);
  setters.setMerchantBalance(wallet.merchantBalance);
  setters.setTransactions(wallet.transactions as Transaction[]);
}

export function WalletProvider({ children }: { children: React.ReactNode }) {
  const [ready, setReady] = useState(false);
  const [signedIn, setSignedIn] = useState(false);
  const [isRegistered, setIsRegistered] = useState(false);
  const [buyerBalance, setBuyerBalance] = useState(0);
  const [merchantBalance, setMerchantBalance] = useState(0);
  const [transactions, setTransactions] = useState<Transaction[]>([]);
  const [online, setOnline] = useState(true);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);
  const [paymentRequest, setPaymentRequest] = useState<PaymentRequest | null>(null);
  const [businessCategory, setBusinessCategory] = useState<BusinessCategory>('Spaza shop');
  const [profile, setProfile] = useState<UserProfile>({
    accountType: 'business',
    name: '',
    phone: '',
  });
  const [biometricAvailable, setBiometricAvailable] = useState(false);
  const [biometricLabel, setBiometricLabel] = useState('Use biometrics');
  const sessionTokenRef = useRef<string | null>(null);
  const [demoMode, setDemoMode] = useState(false);
  const [paystackEnabled, setPaystackEnabled] = useState(false);
  const [paystackNotice, setPaystackNotice] = useState('');

  useEffect(() => {
    setAuthTokenGetter(() => sessionTokenRef.current);
    return () => setAuthTokenGetter(null);
  }, []);

  useEffect(() => {
    if (Platform.OS === 'web') return;
    let cancelled = false;
    Promise.all([
      LocalAuthentication.hasHardwareAsync(),
      LocalAuthentication.isEnrolledAsync(),
    ])
      .then(([hasHardware, isEnrolled]) => ({ hasHardware, isEnrolled }))
      .then((caps) => {
        if (cancelled) return;
        setBiometricAvailable(caps.hasHardware && caps.isEnrolled);
        if (!caps.hasHardware || !caps.isEnrolled) return;
        LocalAuthentication.supportedAuthenticationTypesAsync()
          .then((types) => {
            if (cancelled) return;
            const label = types.includes(LocalAuthentication.AuthenticationType.FACIAL_RECOGNITION)
              ? 'Use Face ID'
              : types.includes(LocalAuthentication.AuthenticationType.FINGERPRINT)
                ? 'Use fingerprint'
                : 'Use biometrics';
            setBiometricLabel(label);
          })
          .catch(() => {
            /* Keep the generic label. */
          });
      })
      .catch(() => {
        /* Biometric support is optional; PIN remains a full fallback. */
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const cacheWallet = useCallback(
    async (wallet: WalletState) => {
      await AsyncStorage.setItem(storageKeys(demoMode).wallet, JSON.stringify(wallet));
      const syncedAt = Date.now();
      setLastSyncedAt(syncedAt);
      await AsyncStorage.setItem(storageKeys(demoMode).syncedAt, String(syncedAt));
    },
    [demoMode],
  );

  const acceptSession = useCallback(
    async (session: { sessionToken: string; profile: ApiProfile; wallet: WalletState }) => {
      const keys = storageKeys(demoMode);
      sessionTokenRef.current = session.sessionToken;
      await AsyncStorage.setItem(keys.session, session.sessionToken);
      const nextProfile = session.profile as UserProfile;
      setProfile(nextProfile);
      if (nextProfile.businessCategory) setBusinessCategory(nextProfile.businessCategory);
      await AsyncStorage.setItem(keys.profile, JSON.stringify(nextProfile));
      applyWalletState(session.wallet, { setBuyerBalance, setMerchantBalance, setTransactions });
      await cacheWallet(session.wallet);
      setIsRegistered(true);
      setSignedIn(true);
      setOnline(true);
    },
    [cacheWallet, demoMode],
  );

  const clearSession = useCallback(async () => {
    sessionTokenRef.current = null;
    await AsyncStorage.removeItem(storageKeys(demoMode).session);
    setSignedIn(false);
  }, [demoMode]);

  // Refresh balances and activity from the pilot server. Marks the app
  // disconnected when the server cannot be reached; cached values stay
  // visible but no transaction can be confirmed while offline.
  const refresh = useCallback(async (): Promise<boolean> => {
    if (!sessionTokenRef.current) return false;
    try {
      const wallet = await apiGetWallet();
      applyWalletState(wallet, { setBuyerBalance, setMerchantBalance, setTransactions });
      await cacheWallet(wallet);
      setOnline(true);
      return true;
    } catch (err: unknown) {
      const status = (err as { status?: number }).status;
      if (status === 401) {
        await clearSession();
        return false;
      }
      setOnline(false);
      return false;
    }
  }, [cacheWallet, clearSession]);

  useEffect(() => {
    let cancelled = false;
    const hydrate = async () => {
      const [token, profileRaw, walletRaw, demoToken, demoProfileRaw, demoWalletRaw, syncedAtRaw, demoSyncedAtRaw] = await Promise.all([
        AsyncStorage.getItem(SESSION_KEY),
        AsyncStorage.getItem(PROFILE_KEY),
        AsyncStorage.getItem(WALLET_CACHE_KEY),
        AsyncStorage.getItem(DEMO_SESSION_KEY),
        AsyncStorage.getItem(DEMO_PROFILE_KEY),
        AsyncStorage.getItem(DEMO_WALLET_CACHE_KEY),
        AsyncStorage.getItem(SYNCED_AT_KEY),
        AsyncStorage.getItem(DEMO_SYNCED_AT_KEY),
      ]);
      if (cancelled) return;
      // A live server session always wins; demo mode only resumes when no
      // server session exists, and is otherwise left dormant and untouched.
      const resumeDemo = !token && !!demoToken;
      const syncedRaw = resumeDemo ? demoSyncedAtRaw : syncedAtRaw;
      const syncedParsed = Number(syncedRaw);
      if (syncedRaw && Number.isFinite(syncedParsed) && syncedParsed > 0) setLastSyncedAt(syncedParsed);
      if (resumeDemo) {
        setApiDemoMode(true);
        setDemoMode(true);
      }
      if (!resumeDemo && profileRaw) {
        try {
          const stored = JSON.parse(profileRaw) as UserProfile;
          setProfile(stored);
          if (stored.businessCategory) setBusinessCategory(stored.businessCategory);
          setIsRegistered(true);
        } catch {
          await AsyncStorage.removeItem(PROFILE_KEY);
        }
      }
      if (!resumeDemo && walletRaw) {
        try {
          const cached = JSON.parse(walletRaw) as WalletState;
          applyWalletState(cached, { setBuyerBalance, setMerchantBalance, setTransactions });
        } catch {
          await AsyncStorage.removeItem(WALLET_CACHE_KEY);
        }
      }
      if (resumeDemo && demoProfileRaw) {
        try {
          const stored = JSON.parse(demoProfileRaw) as UserProfile;
          setProfile(stored);
          if (stored.businessCategory) setBusinessCategory(stored.businessCategory);
          setIsRegistered(true);
        } catch {
          await AsyncStorage.removeItem(DEMO_PROFILE_KEY);
        }
      }
      if (resumeDemo && demoWalletRaw) {
        try {
          const cached = JSON.parse(demoWalletRaw) as WalletState;
          applyWalletState(cached, { setBuyerBalance, setMerchantBalance, setTransactions });
        } catch {
          await AsyncStorage.removeItem(DEMO_WALLET_CACHE_KEY);
        }
      }
      const activeToken = token || (resumeDemo ? demoToken : null);
      if (activeToken) {
        sessionTokenRef.current = activeToken;
        setSignedIn(true);
        // Confirm the session and pull fresh state; failure marks the app
        // disconnected rather than confirming anything stale.
        void refresh();
      }
      setReady(true);
    };
    void hydrate();
    return () => {
      cancelled = true;
    };
  }, [refresh]);

  // Event-driven connectivity on web: no polling loop. The browser's own
  // online/offline events flip the status, and regaining connectivity pulls
  // one fresh sync. Native platforms keep failure-sniffing on refresh.
  useEffect(() => {
    if (Platform.OS !== 'web' || typeof window === 'undefined') return;
    const handleOffline = () => setOnline(false);
    // A browser online event is a hint, not proof of reachability: refresh
    // sets the final state from the server's actual answer (and only stamps
    // the sync time when that answer arrives).
    const handleOnline = () => {
      void refresh();
    };
    window.addEventListener('offline', handleOffline);
    window.addEventListener('online', handleOnline);
    return () => {
      window.removeEventListener('offline', handleOffline);
      window.removeEventListener('online', handleOnline);
    };
  }, [refresh]);

  const login = useCallback(
    async (pin: string): Promise<LoginOutcome> => {
      const phone = profile.phone;
      if (!phone) return 'WRONG_PIN';
      try {
        const session = await apiLogin({ phone, pin });
        await acceptSession(session);
        return 'OK';
      } catch (err: unknown) {
        // ApiError carries an HTTP status; a network drop has none. Only a
        // server-side rejection should blame the PIN.
        const status = (err as { status?: number })?.status;
        if (status === 401 || status === 429) return 'WRONG_PIN';
        setOnline(false);
        return 'OFFLINE';
      }
    },
    [profile.phone, acceptSession],
  );

  // Existing-account login from a device that has no local profile: the
  // caller supplies the phone number explicitly (the welcome-back PIN pad
  // uses the stored profile instead). Same server endpoint, same generic
  // 401 wording - no phone-enumeration signal added on the client either.
  const loginWithPhone = useCallback(
    async (phone: string, pin: string): Promise<LoginOutcome> => {
      try {
        const session = await apiLogin({ phone: phone.trim(), pin });
        await acceptSession(session);
        return 'OK';
      } catch (err: unknown) {
        const status = (err as { status?: number })?.status;
        if (status === 401 || status === 429) return 'WRONG_PIN';
        setOnline(false);
        return 'OFFLINE';
      }
    },
    [acceptSession],
  );

  const biometricLogin = useCallback(async () => {
    // Biometrics unlock the existing server session on this device; they never
    // create a session by themselves.
    if (sessionTokenRef.current) {
      setSignedIn(true);
      void refresh();
    }
  }, [refresh]);

  const verifyBiometrics = useCallback(async (): Promise<boolean> => {
    if (Platform.OS === 'web') return false;
    if (!biometricAvailable) return false;
    try {
      const result = await LocalAuthentication.authenticateAsync({
        promptMessage: 'Paymerch Mobile',
        fallbackLabel: 'Use PIN',
        cancelLabel: 'Cancel',
        disableDeviceFallback: true,
      });
      return result.success;
    } catch {
      return false;
    }
  }, [biometricAvailable]);

  // Re-verifies the account PIN against the pilot server and returns a
  // single-use, short-lived token bound to one specific action. The money
  // endpoints reject calls without it, so a PIN check can never authorize
  // anything other than the intended action. Biometrics unlock the app but
  // never authorize money movement.
  const requestReauth = useCallback(async (pin: string, action: ReauthAction): Promise<string | null> => {
    try {
      const result = await apiVerifyPin({ pin, action });
      return result.ok && result.reauthToken ? result.reauthToken : null;
    } catch {
      return null;
    }
  }, []);

  const registerAccount = useCallback(
    async (nextProfile: UserProfile, pin: string): Promise<boolean> => {
      try {
        const session = await apiRegister({ ...nextProfile, pin });
        await acceptSession(session);
        return true;
      } catch {
        return false;
      }
    },
    [acceptSession],
  );

  // Explicit opt-in demo mode: only from a signed-out state, never as a
  // reaction to a network failure, and never over a live server session.
  const enterDemoMode = useCallback(async () => {
    if (signedIn || sessionTokenRef.current) return;
    setApiDemoMode(true);
    setDemoMode(true);
    const demoProfile = (await demoApi.prepareDemo()) as UserProfile;
    setProfile(demoProfile);
    if (demoProfile.businessCategory) setBusinessCategory(demoProfile.businessCategory);
    await AsyncStorage.setItem(DEMO_PROFILE_KEY, JSON.stringify(demoProfile));
    setIsRegistered(true);
    setSignedIn(false);
    setOnline(true);
    setPaymentRequest(null);
  }, [signedIn]);

  const exitDemoMode = useCallback(async () => {
    try {
      await demoApi.logout();
    } catch {
      // Local sign-out still proceeds.
    }
    sessionTokenRef.current = null;
    await AsyncStorage.removeItem(DEMO_SESSION_KEY);
    await AsyncStorage.removeItem(DEMO_WALLET_CACHE_KEY);
    setApiDemoMode(false);
    setDemoMode(false);
    setSignedIn(false);
    setPaymentRequest(null);
    setBuyerBalance(0);
    setMerchantBalance(0);
    setTransactions([]);
    // Restore any stored server profile so the pilot auth screen returns to
    // its previous state; server storage was never touched while in demo.
    const profileRaw = await AsyncStorage.getItem(PROFILE_KEY);
    if (profileRaw) {
      try {
        const stored = JSON.parse(profileRaw) as UserProfile;
        setProfile(stored);
        if (stored.businessCategory) setBusinessCategory(stored.businessCategory);
        setIsRegistered(true);
        return;
      } catch {
        await AsyncStorage.removeItem(PROFILE_KEY);
      }
    }
    setProfile({ accountType: 'business', name: '', phone: '' });
    setIsRegistered(false);
  }, []);

  const switchDemoProfile = useCallback(async () => {
    if (!demoMode) return;
    try {
      await demoApi.logout();
    } catch {
      // Local sign-out still proceeds.
    }
    sessionTokenRef.current = null;
    await AsyncStorage.removeItem(DEMO_SESSION_KEY);
    await AsyncStorage.removeItem(DEMO_WALLET_CACHE_KEY);
    setSignedIn(false);
    setBuyerBalance(0);
    setMerchantBalance(0);
    setTransactions([]);
    const next = (await demoApi.otherDemoProfile(profile.phone)) as UserProfile;
    setProfile(next);
    if (next.businessCategory) setBusinessCategory(next.businessCategory);
    await AsyncStorage.setItem(DEMO_PROFILE_KEY, JSON.stringify(next));
  }, [demoMode, profile.phone]);

  const logout = useCallback(async () => {
    try {
      await apiLogout();
    } catch {
      // Local sign-out still proceeds when the server cannot be reached.
    }
    await clearSession();
  }, [clearSession]);

  const toggleOnline = useCallback(() => {
    setOnline((value) => {
      const next = !value;
      if (next) void refresh();
      return next;
    });
  }, [refresh]);

  const syncPending = useCallback(() => {
    void refresh();
  }, [refresh]);

  const createPaymentRequest = useCallback(
    async (amount: number, pin: string): Promise<PaymentRequest | null> => {
      if (!online) return null;
      if (!Number.isFinite(amount) || amount <= 0 || Math.round(amount * 100) > Math.round(buyerBalance * 100)) {
        return null;
      }
      const reauthToken = await requestReauth(pin, 'create-payment-request');
      if (!reauthToken) return null;
      try {
        const request = await apiCreatePaymentRequest({ amount: Math.round(amount * 100) / 100, reauthToken });
        const mapped: PaymentRequest = {
          token: request.token,
          amount: request.amount,
          expiresAt: request.expiresAt,
        };
        setPaymentRequest(mapped);
        return mapped;
      } catch {
        return null;
      }
    },
    [online, requestReauth, buyerBalance],
  );

  const previewPaymentRequest = useCallback(
    async (token: string): Promise<PaymentRequestPreview | null> => {
      if (!online) return null;
      try {
        const detail = await apiGetPaymentRequest(token);
        return {
          token: detail.token,
          amount: detail.amount,
          expiresAt: detail.expiresAt,
          payerName: detail.payerName,
          status: detail.status,
        };
      } catch {
        return null;
      }
    },
    [online],
  );

  const completePayment = useCallback(
    async (
      request: PaymentRequest,
      _payerName: string,
      pin: string,
    ): Promise<CompletePaymentResult> => {
      if (!request || typeof request.token !== 'string' || request.token.length === 0) {
        return 'INVALID_REQUEST';
      }
      if (!online) return 'INVALID_REQUEST';
      const reauthToken = await requestReauth(pin, 'complete-payment');
      if (!reauthToken) return 'INVALID_AUTH';
      try {
        const response = await apiCompletePaymentRequest(request.token, { reauthToken });
        applyWalletState(response.wallet, { setBuyerBalance, setMerchantBalance, setTransactions });
        await cacheWallet(response.wallet);
        if (response.result === 'SUCCESS') {
          setPaymentRequest((current) => (current?.token === request.token ? null : current));
        }
        return response.result;
      } catch (err: unknown) {
        // 4xx answers are real server rejections with known outcomes. No
        // status (network drop) or a 5xx means the answer was lost after the
        // settlement attempt - it may still have landed (the route can fail
        // after the transaction commits), so the outcome is unknown.
        const status = (err as { status?: number })?.status;
        return status && status < 500 ? 'INVALID_REQUEST' : 'UNKNOWN';
      }
    },
    [requestReauth, online, cacheWallet],
  );

  const verifyReceipt = useCallback(async (token: string, expectedAmount: number): Promise<'RECEIVED' | 'NOT_RECEIVED' | 'UNREACHABLE'> => {
    try {
      // Always a fresh authenticated fetch, never the local cache. A positive
      // match is proof of receipt: binding requires the exact token reference
      // AND the exact amount in our own ledger, so no other payment can pass
      // as this one. Absence is NOT proof of non-payment: the settled answer
      // may have been lost, other activity can push an entry past the wallet
      // endpoint's newest-50 window, or a retry may settle later. The caller
      // treats NOT_RECEIVED as unconfirmed and steers to reconcile, never to
      // charge again.
      const wallet = await apiGetWallet();
      applyWalletState(wallet, { setBuyerBalance, setMerchantBalance, setTransactions });
      await cacheWallet(wallet);
      const received = (wallet.transactions ?? []).some(
        (tx) => tx.reference === token && tx.amount === expectedAmount,
      );
      return received ? 'RECEIVED' : 'NOT_RECEIVED';
    } catch {
      return 'UNREACHABLE';
    }
  }, [cacheWallet]);

  // VAS vending is not part of the pilot build; the screen is disabled in the UI.
  const vendVas = useCallback(
    (_kind: 'VAS_ELEC' | 'VAS_AIRTIME', _amount: number, _destination: string): string | null => null,
    [],
  );

  const cashOut = useCallback(
    async (amount: number, pin: string): Promise<boolean> => {
      if (!online) return false;
      const safeAmount = Math.round(amount * 100) / 100;
      if (safeAmount <= 0 || safeAmount > merchantBalance) return false;
      const reauthToken = await requestReauth(pin, 'cash-out');
      if (!reauthToken) return false;
      try {
        const wallet = await apiCashOut({ amount: safeAmount, reauthToken });
        applyWalletState(wallet, { setBuyerBalance, setMerchantBalance, setTransactions });
        await cacheWallet(wallet);
        return true;
      } catch {
        return false;
      }
    },
    [online, requestReauth, merchantBalance, cacheWallet],
  );

  // Test-money top-up: credits the active wallet on the pilot server (or the
  // demo store in demo mode). No real debit happens.
  const topUp = useCallback(
    async (amount: number, pin: string): Promise<boolean> => {
      if (!online) return false;
      const safeAmount = Math.round(amount * 100) / 100;
      if (safeAmount <= 0) return false;
      const reauthToken = await requestReauth(pin, 'top-up');
      if (!reauthToken) return false;
      try {
        const wallet = await apiTopUp({ amount: safeAmount, reauthToken });
        applyWalletState(wallet, { setBuyerBalance, setMerchantBalance, setTransactions });
        await cacheWallet(wallet);
        return true;
      } catch {
        return false;
      }
    },
    [online, requestReauth, cacheWallet],
  );

  // Paystack TEST checkout (web only). The server credits the wallet only
  // after Paystack confirms the payment; the app just sends the user there
  // and checks the result when they come back.
  useEffect(() => {
    if (Platform.OS !== 'web' || demoMode) return;
    let cancelled = false;
    customFetch<{ enabled: boolean }>('/api/wallet/paystack/status')
      .then((r) => { if (!cancelled) setPaystackEnabled(Boolean(r?.enabled)); })
      .catch(() => { if (!cancelled) setPaystackEnabled(false); });
    return () => { cancelled = true; };
  }, [demoMode]);

  useEffect(() => {
    if (Platform.OS !== 'web' || demoMode || !signedIn || !online) return;
    let reference = '';
    try {
      const params = new URLSearchParams(window.location.search);
      reference = params.get('reference') || params.get('trxref') || window.localStorage.getItem('paymerch-paystack-ref') || '';
    } catch { /* storage unavailable */ }
    if (!/^pm_[a-f0-9]{32}$/.test(reference)) return;
    let cancelled = false;
    customFetch<{ result: string; wallet?: WalletState }>('/api/wallet/paystack/verify', {
      method: 'POST',
      body: JSON.stringify({ reference }),
    })
      .then(async (r) => {
        if (cancelled) return;
        if (r.result === 'PENDING') {
          setPaystackNotice('Your Paystack payment is still being confirmed. Reopen the app in a minute.');
          return;
        }
        try {
          window.localStorage.removeItem('paymerch-paystack-ref');
          window.history.replaceState({}, '', window.location.pathname);
        } catch { /* ignore */ }
        if (r.result === 'CREDITED' && r.wallet) {
          applyWalletState(r.wallet, { setBuyerBalance, setMerchantBalance, setTransactions });
          await cacheWallet(r.wallet);
          setPaystackNotice('Paystack test payment received. Your wallet has been topped up with test money.');
        } else if (r.result === 'ALREADY_CREDITED') {
          setPaystackNotice('That Paystack payment was already added to your wallet.');
        } else {
          setPaystackNotice('The Paystack payment was not completed, so nothing was added.');
        }
      })
      .catch(() => {
        if (!cancelled) setPaystackNotice('Could not check the Paystack payment yet. Reopen the app to try again.');
      });
    return () => { cancelled = true; };
  }, [signedIn, online, demoMode, cacheWallet]);

  const clearPaystackNotice = useCallback(() => setPaystackNotice(''), []);

  const startPaystackTopUp = useCallback(
    async (amount: number, pin: string): Promise<boolean> => {
      if (!online || demoMode || Platform.OS !== 'web') return false;
      const safeAmount = Math.round(amount * 100) / 100;
      if (safeAmount < 1) return false;
      const reauthToken = await requestReauth(pin, 'top-up');
      if (!reauthToken) return false;
      try {
        const r = await customFetch<{ authorizationUrl: string; reference: string }>('/api/wallet/paystack/start', {
          method: 'POST',
          body: JSON.stringify({ amount: safeAmount, reauthToken }),
        });
        try { window.localStorage.setItem('paymerch-paystack-ref', r.reference); } catch { /* ignore */ }
        window.location.assign(r.authorizationUrl);
        return true;
      } catch {
        return false;
      }
    },
    [online, demoMode, requestReauth],
  );

  const updateBusinessCategory = useCallback((category: BusinessCategory) => {
    setBusinessCategory(category);
    setProfile((current) =>
      current.accountType === 'business'
        ? { ...current, businessCategory: category }
        : current,
    );
  }, []);

  const value = useMemo(
    () => ({
      ready,
      signedIn,
      isRegistered,
      buyerBalance,
      merchantBalance,
      transactions,
      online,
      paymentRequest,
      businessCategory,
      profile,
      biometricAvailable,
      biometricLabel,
      lastSyncedAt,
      login,
      loginWithPhone,
      biometricLogin,
      verifyBiometrics,
      registerAccount,
      logout,
      toggleOnline,
      syncPending,
      createPaymentRequest,
      previewPaymentRequest,
      verifyReceipt,
      completePayment,
      vendVas,
      cashOut,
      topUp,
      paystackEnabled,
      paystackNotice,
      clearPaystackNotice,
      startPaystackTopUp,
      setBusinessCategory: updateBusinessCategory,
      demoMode,
      demoPin: DEMO_PIN,
      enterDemoMode,
      exitDemoMode,
      switchDemoProfile,
    }),
    [
      ready,
      signedIn,
      isRegistered,
      buyerBalance,
      merchantBalance,
      transactions,
      online,
      paymentRequest,
      businessCategory,
      profile,
      biometricAvailable,
      biometricLabel,
      lastSyncedAt,
      login,
      loginWithPhone,
      biometricLogin,
      verifyBiometrics,
      registerAccount,
      logout,
      toggleOnline,
      syncPending,
      createPaymentRequest,
      previewPaymentRequest,
      verifyReceipt,
      completePayment,
      vendVas,
      cashOut,
      topUp,
      paystackEnabled,
      paystackNotice,
      clearPaystackNotice,
      startPaystackTopUp,
      updateBusinessCategory,
      demoMode,
      enterDemoMode,
      exitDemoMode,
      switchDemoProfile,
    ],
  );

  return <WalletContext.Provider value={value}>{children}</WalletContext.Provider>;
}

export function useWallet() {
  const value = useContext(WalletContext);
  if (!value) throw new Error('useWallet must be used inside WalletProvider');
  return value;
}
