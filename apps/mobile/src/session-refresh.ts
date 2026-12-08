// Restore the stored session on launch and refresh it before it expires (T-1251, REQ-AUTH-007).
//
// - `restore()` reads the pair a previous launch left (`session.stored()`): a still-valid access token signs in with no network call;
//   one past `accessExpiresAt`, or within `REFRESH_SKEW_MS` of it, makes one `refreshToken` call and signs in with the new pair.
// - `accessToken()` is the SDK's `getAccessToken`: a call made within the skew of expiry refreshes first. The refresh is single-flight,
//   so ten concurrent calls cause one `refreshToken` call and all carry the new token.
// - A refused refresh (401 or 403, which includes reuse of a rotated token: the server then revokes the family) signs the member out
//   and clears the stored pair; the install id is kept. A network error or a 5xx keeps the stored pair and signs no one out; it never
//   loops: a launch restores once, and a session retries no sooner than `RETRY_AFTER_MS` later.
// - The new pair goes through `session.signIn`, which writes the rotated refresh token to the store before the new access token is in
//   memory, so a crash between the two cannot leave the old, spent refresh token stored.
//
// No token is passed to `console`, an error message or a route: every failure is swallowed into a state, never rethrown.
import { createClient } from '@zuz/sdk';
import type { Now } from './clock.ts';
import type { Session, TokenPair } from './session.ts';

/** A token this close to its expiry (or past it) is refreshed before use. */
export const REFRESH_SKEW_MS = 60_000;
/** After a refresh failed for a reason that is not a refusal, a signed-in session waits this long before trying again. */
export const RETRY_AFTER_MS = 30_000;

/** One `refreshToken` call: the refresh token as the bearer and the install id in the body. Rejects with an error carrying `status` on a refusal. */
export type RefreshCall = (refreshToken: string, deviceId: string) => Promise<TokenPair>;

export interface SessionRefresher {
  /** Launch: sign in from the stored pair, refreshing it first when it is expiring. Resolves once, never rejects. */
  restore(): Promise<void>;
  /** The access token to send: refreshed first when within the skew of expiry; undefined while signed out. Never rejects. */
  accessToken(): Promise<string | undefined>;
}

export interface RefresherOptions {
  session: Session;
  now: Now;
  refresh: RefreshCall;
  /** Called after a refused refresh signed the member out, so the layout can send them to sign-in. */
  onSignedOut?: () => void;
}

/** `refreshToken` through the SDK, over its own client so the bearer is the refresh token and never the access token. */
export function sdkRefresh(options: { baseUrl: string; fetch?: typeof fetch | undefined }): RefreshCall {
  return async (refreshToken, deviceId) => {
    const client = createClient({ baseUrl: options.baseUrl, getAccessToken: () => refreshToken, ...(options.fetch ? { fetch: options.fetch } : {}) });
    const pair = await client.post('/auth/token/refresh', { body: { deviceId } });
    // A 200 that is not a token pair is a failed refresh, not a sign-in.
    if (typeof pair?.accessToken !== 'string' || typeof pair.refreshToken !== 'string' || typeof pair.accessExpiresAt !== 'string') throw new Error('Refresh answered without a token pair');
    return { accessToken: pair.accessToken, refreshToken: pair.refreshToken, accessExpiresAt: pair.accessExpiresAt, ...(pair.restrictedUntil ? { restrictedUntil: pair.restrictedUntil } : {}) };
  };
}

/** The server said no to this refresh token: unauthenticated (including a reused one) or forbidden. */
function refused(e: unknown): boolean {
  const status = typeof e === 'object' && e !== null ? (e as { status?: unknown }).status : undefined;
  return status === 401 || status === 403;
}

export function createSessionRefresher({ session, now, refresh, onSignedOut }: RefresherOptions): SessionRefresher {
  let restoring: Promise<void> | undefined;
  let flight: Promise<void> | undefined;
  let retryAt = 0;

  /** Expired, within the skew of expiring, or an expiry that is not a date: refresh it. */
  const expiring = (pair: TokenPair): boolean => {
    const at = Date.parse(pair.accessExpiresAt);
    return Number.isNaN(at) || at - now().getTime() <= REFRESH_SKEW_MS;
  };

  /** Whether the session is still the one this refresh began with: not signed out, not signed in again, not rotated by someone else. */
  const unchanged = (pair: TokenPair, fromStore: boolean): boolean => (fromStore ? session.current() === undefined : session.current()?.refreshToken === pair.refreshToken);

  /** The one refresh in flight; a caller that arrives meanwhile joins it. */
  const run = (pair: TokenPair, fromStore: boolean): Promise<void> => {
    flight ??= (async () => {
      try {
        let next: TokenPair;
        try {
          next = await refresh(pair.refreshToken, session.deviceId());
        } catch (e) {
          if (!unchanged(pair, fromStore)) return;
          if (refused(e)) {
            session.signOut();
            try {
              onSignedOut?.();
            } catch {
              // a listener that throws must not break the sign-out
            }
          } else {
            retryAt = now().getTime() + RETRY_AFTER_MS;
          }
          return;
        }
        // A member who signed in, or out, while this was in flight keeps what they did.
        if (unchanged(pair, fromStore)) session.signIn(next);
      } finally {
        flight = undefined;
      }
    })();
    return flight;
  };

  return {
    restore() {
      restoring ??= (async () => {
        const kept = session.stored();
        if (!kept || session.current()) return;
        if (expiring(kept)) await run(kept, true);
        else session.signIn(kept);
      })();
      return restoring;
    },
    async accessToken() {
      await restoring;
      await flight;
      const current = session.current();
      if (!current) return undefined;
      if (expiring(current) && now().getTime() >= retryAt) await run(current, false);
      return session.accessToken();
    },
  };
}
