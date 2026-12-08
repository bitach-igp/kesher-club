// Tokens and the install id in the platform secure store (T-1250), behind the existing `Session` and `InstallIdStore` seams.
// Only types come from `expo-secure-store`: the factories take the module as an argument, so Vitest and the web bundle never load
// native code (the one file that imports it is `native-bindings.native.ts`).
//
// Nothing here passes a token to `console`, an error message or a thrown error. A store that fails is reported through `onError` as a
// fixed message with no cause, and the launch carries on from memory.
import type { KeychainAccessibilityConstant, SecureStoreOptions } from 'expo-secure-store';
import type { InstallIdStore, Session, TokenPair } from './session.ts';

/** The slice of `expo-secure-store` this app uses: its synchronous reads and writes, async delete and the accessibility constant. */
export interface SecureKeyStore {
  readonly WHEN_UNLOCKED_THIS_DEVICE_ONLY: KeychainAccessibilityConstant;
  getItem(key: string, options?: SecureStoreOptions): string | null;
  setItem(key: string, value: string, options?: SecureStoreOptions): void;
  deleteItemAsync(key: string, options?: SecureStoreOptions): Promise<void>;
}

/** The secure store allows only letters, digits, `.`, `-` and `_` in a key; these two keep to `^zuz\.[a-zA-Z.]+$`. */
export const SESSION_KEY = 'zuz.session';
export const INSTALL_ID_KEY = 'zuz.installId';

/** What a store failure becomes: it names the step, never the key's value. */
const FAILED = {
  read: 'Secure store read failed',
  write: 'Secure store write failed',
  delete: 'Secure store delete failed',
} as const;

/** Every write stays on this device: no iCloud keychain sync, no restore onto another phone (iOS; Android is the backup rules in app.json). */
const writeOptions = (store: SecureKeyStore): SecureStoreOptions => ({ keychainAccessible: store.WHEN_UNLOCKED_THIS_DEVICE_ONLY });

/** The install id's home on a phone: `installId()` reads it from here, else makes one and keeps it here. It survives sign-out. */
export function secureInstallIdStore(store: SecureKeyStore): InstallIdStore {
  return {
    getItem: (key) => store.getItem(key),
    setItem: (key, value) => store.setItem(key, value, writeOptions(store)),
  };
}

/** Whether a stored value is a pair this app wrote: JSON with a refresh token. The shape beyond that is T-1251's to restore. */
function usable(raw: string): boolean {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return false;
    const refresh = (value as { refreshToken?: unknown }).refreshToken;
    return typeof refresh === 'string' && refresh.length > 0;
  } catch {
    return false;
  }
}

/**
 * A `Session` that keeps the token pair in memory and writes it under one key as JSON. `signOut` clears memory at once and then deletes
 * the key; the install id key is never touched. `setOtpSession` is memory only. At start a stored pair that is not valid JSON or has no
 * `refreshToken` is deleted; a good one is left alone and does not sign anyone in (restoring it is T-1251).
 */
export function secureSession(store: SecureKeyStore, deviceId: string, onError: (error: Error) => void = () => undefined): Session {
  let tokens: TokenPair | undefined;
  let otp: string | undefined;
  const fail = (step: keyof typeof FAILED) => {
    try {
      onError(new Error(FAILED[step]));
    } catch {
      // a reporter that throws must not break a sign-in
    }
  };
  const remove = () => {
    try {
      store.deleteItemAsync(SESSION_KEY).catch(() => fail('delete'));
    } catch {
      fail('delete');
    }
  };

  try {
    const stored = store.getItem(SESSION_KEY);
    if (stored !== null && !usable(stored)) remove();
  } catch {
    fail('read');
  }

  return {
    signIn: (t) => {
      tokens = t;
      otp = undefined;
      try {
        const kept: TokenPair = { accessToken: t.accessToken, refreshToken: t.refreshToken, accessExpiresAt: t.accessExpiresAt, ...(t.restrictedUntil ? { restrictedUntil: t.restrictedUntil } : {}) };
        store.setItem(SESSION_KEY, JSON.stringify(kept), writeOptions(store));
      } catch {
        fail('write');
      }
    },
    signOut: () => {
      tokens = undefined;
      otp = undefined;
      remove();
    },
    setOtpSession: (t) => void (otp = t),
    accessToken: () => tokens?.accessToken,
    otpSession: () => otp,
    deviceId: () => deviceId,
    restrictedUntil: () => tokens?.restrictedUntil,
  };
}
