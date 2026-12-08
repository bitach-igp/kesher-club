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

/**
 * The pair a stored value holds, or undefined when it is not one this app wrote: JSON with a refresh token. A missing or non-text access
 * token or expiry comes back empty, which the restore reads as expired, so the refresh token alone is enough to get a new pair.
 */
function parse(raw: string): TokenPair | undefined {
  try {
    const value: unknown = JSON.parse(raw);
    if (typeof value !== 'object' || value === null) return undefined;
    const v = value as { accessToken?: unknown; refreshToken?: unknown; accessExpiresAt?: unknown; restrictedUntil?: unknown };
    if (typeof v.refreshToken !== 'string' || v.refreshToken.length === 0) return undefined;
    return {
      accessToken: typeof v.accessToken === 'string' ? v.accessToken : '',
      refreshToken: v.refreshToken,
      accessExpiresAt: typeof v.accessExpiresAt === 'string' ? v.accessExpiresAt : '',
      ...(typeof v.restrictedUntil === 'string' && v.restrictedUntil ? { restrictedUntil: v.restrictedUntil } : {}),
    };
  } catch {
    return undefined;
  }
}

/**
 * A `Session` that keeps the token pair in memory and writes it under one key as JSON. `signOut` clears memory at once and then deletes
 * the key; the install id key is never touched. `setOtpSession` is memory only. At start a stored pair that is not valid JSON or has no
 * `refreshToken` is deleted; a good one is left alone and does not sign anyone in: it is offered through `stored()` and restoring it is
 * `createSessionRefresher` (T-1251).
 *
 * The session key's operations run in order (T-1251). A delete is asynchronous and a write is synchronous, so a write made while a
 * delete is pending waits behind it (and a delete behind a waiting write), and a late delete can never erase a newer pair. With nothing
 * pending a write still lands before `signIn` returns, and it lands before the new access token is in memory: the rotated refresh token
 * is stored first.
 */
export function secureSession(store: SecureKeyStore, deviceId: string, onError: (error: Error) => void = () => undefined): Session {
  let tokens: TokenPair | undefined;
  let otp: string | undefined;
  let found: TokenPair | undefined;
  let generation = 0;
  const fail = (step: keyof typeof FAILED) => {
    try {
      onError(new Error(FAILED[step]));
    } catch {
      // a reporter that throws must not break a sign-in
    }
  };
  // The chain every store operation on the session key waits in; `pending` counts those not yet finished.
  let chain: Promise<void> = Promise.resolve();
  let pending = 0;
  const enqueue = (op: () => Promise<void> | void) => {
    pending += 1;
    chain = chain.then(async () => {
      try {
        await op();
      } catch {
        // each operation reports its own failure; the chain carries on
      } finally {
        pending -= 1;
      }
    });
  };
  const remove = () =>
    enqueue(async () => {
      try {
        await store.deleteItemAsync(SESSION_KEY);
      } catch {
        fail('delete');
      }
    });
  const write = (raw: string) => {
    const put = () => {
      try {
        store.setItem(SESSION_KEY, raw, writeOptions(store));
      } catch {
        fail('write');
        // The old pair on disk is spent once this one was issued (rotation): a launch that replayed it would trip reuse detection and
        // revoke the session. Better stored nothing; the new tokens stay in memory for this launch.
        remove();
      }
    };
    if (pending === 0) put();
    else enqueue(put);
  };

  try {
    const stored = store.getItem(SESSION_KEY);
    if (stored !== null) {
      found = parse(stored);
      if (!found) remove();
    }
  } catch {
    fail('read');
  }

  return {
    signIn: (t) => {
      generation += 1;
      found = undefined;
      otp = undefined;
      const kept: TokenPair = { accessToken: t.accessToken, refreshToken: t.refreshToken, accessExpiresAt: t.accessExpiresAt, ...(t.restrictedUntil ? { restrictedUntil: t.restrictedUntil } : {}) };
      write(JSON.stringify(kept));
      tokens = t;
    },
    signOut: () => {
      generation += 1;
      found = undefined;
      tokens = undefined;
      otp = undefined;
      remove();
    },
    setOtpSession: (t) => void (otp = t),
    accessToken: () => tokens?.accessToken,
    otpSession: () => otp,
    deviceId: () => deviceId,
    restrictedUntil: () => tokens?.restrictedUntil,
    current: () => tokens,
    stored: () => found,
    generation: () => generation,
  };
}
