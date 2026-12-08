// Signed-in session holder. Tokens are kept in memory here; on a phone `secureSession` (secure-session.ts, T-1250)
// also writes them to the secure store. Nothing in this module logs or serialises them.
import { createContext, useContext } from 'react';

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  accessExpiresAt: string;
  /** Set during the 24 h recovery hold (REQ-AUTH-003). */
  restrictedUntil?: string;
}

export interface Session {
  signIn(tokens: TokenPair): void;
  signOut(): void;
  /** Short-lived token from verifyOtp, used only to enrol a passkey. */
  setOtpSession(token: string | undefined): void;
  accessToken(): string | undefined;
  otpSession(): string | undefined;
  /**
   * This install's id: generated once, kept in the secure store, sent with every passkey ceremony and
   * refresh. It names the app install, not the hardware, and survives sign-out.
   */
  deviceId(): string;
  restrictedUntil(): string | undefined;
  /** The signed-in pair (T-1251): what the refresh reads the expiry and the refresh token from. Never logged. */
  current(): TokenPair | undefined;
  /** The pair a previous launch left in the secure store, read once at start; none on web (T-1251). Restoring it is `createSessionRefresher`. */
  stored(): TokenPair | undefined;
  /** Counts every `signIn` and `signOut`: a refresh that began at one count and ends at another lost a race and is dropped (T-1251). */
  generation(): number;
}

export function memorySession(deviceId: string): Session {
  let tokens: TokenPair | undefined;
  let otp: string | undefined;
  let generation = 0;
  return {
    signIn: (t) => {
      generation += 1;
      tokens = t;
      otp = undefined;
    },
    signOut: () => {
      generation += 1;
      tokens = undefined;
      otp = undefined;
    },
    setOtpSession: (t) => void (otp = t),
    accessToken: () => tokens?.accessToken,
    otpSession: () => otp,
    deviceId: () => deviceId,
    restrictedUntil: () => tokens?.restrictedUntil,
    current: () => tokens,
    stored: () => undefined,
    generation: () => generation,
  };
}

/** Where an install id lives between launches; the browser's localStorage on web, the platform secure store on a phone. */
export interface InstallIdStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

const INSTALL_ID_KEY = 'zuz.installId';

/**
 * This install's id (T-0033): read from the store, else made once and kept there. A store that throws
 * (private window, blocked storage) still gets an id for this launch, so a sign-in never goes without
 * one. The native app keeps it in the secure store instead (`secureInstallIdStore`, T-1250).
 */
export function installId(store: InstallIdStore | undefined, newId: () => string): string {
  try {
    const kept = store?.getItem(INSTALL_ID_KEY);
    if (kept) return kept;
  } catch {
    // fall through to a fresh id
  }
  const id = newId();
  try {
    store?.setItem(INSTALL_ID_KEY, id);
  } catch {
    // this launch keeps it in memory
  }
  return id;
}

export const SessionContext = createContext<Session | undefined>(undefined);
export const SessionProvider = SessionContext.Provider;
export function useSession(): Session {
  const s = useContext(SessionContext);
  if (!s) throw new Error('SessionProvider is missing');
  return s;
}
