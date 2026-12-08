// The push token's life follows the session's (T-1255): registered after sign-in (and after a restored session at launch, T-1251),
// removed on sign-out. `withPush` wraps a `Session`, so every sign-in and sign-out, whoever calls it, goes through here.
//
// - Push is never on the critical path. `signIn` and `signOut` do their own work first and synchronously; the permission, the token and
//   the registrar run after, and whatever they do (reject, throw, never answer) is swallowed.
// - Only a sign-in from signed out registers. A sign-in while signed in is the refresh rotating the pair (T-1251): nothing new.
// - `signOut` clears the session first, so the member is signed out even offline, then asks the registrar to remove the token with the
//   access token captured before the clear (the client has none after it). Nothing is removed when nothing was registered.
// - A change of the device's push token (`PushSource.onTokenChange`) re-registers while signed in and is ignored otherwise.
//
// No push token is passed to `console`, an error message or a route: every failure is swallowed into "no push", never rethrown.
import type { Session, TokenPair } from './session.ts';

/** The server side of registration. The app's binding to the API is T-1258; until then it is an unbound entry that always rejects. */
export interface PushRegistrar {
  /** Registers the Expo push token for the signed-in member's device, with the client's current access token. */
  register(pushToken: string): Promise<void>;
  /** Removes this device's push token. The access token is the one held before sign-out cleared the session. */
  remove(accessToken: string): Promise<void>;
}

/** The phone's push token, behind a seam so tests and the web build never load `expo-notifications` (`native-push.ts`). */
export interface PushSource {
  /** The Expo push token, asking for notification permission once if it is undetermined. Undefined: no push (denied, no EAS project id, a failure). */
  token(): Promise<string | undefined>;
  /** Calls the listener, with no argument, when the device's push token changes. Returns its remover. */
  onTokenChange(listener: () => void): () => void;
}

/** Runs `work`, whatever it does: a rejection or a throw is no result. */
async function attempt<T>(work: () => Promise<T> | T): Promise<T | undefined> {
  try {
    return await work();
  } catch {
    return undefined;
  }
}

export function withPush(session: Session, registrar: PushRegistrar, push: PushSource): Session {
  /** The registration in flight or done for the current sign-in; absent until the registrar has been called. */
  let registration: Promise<unknown> | undefined;
  /** Changes on a sign-out and on a sign-in from signed out, never on a refresh rotating the pair (which bumps `session.generation()`). */
  let epoch = 0;

  /** Gets the token and registers it, unless the member signed out or in again meanwhile (the epoch moved); a rotation of the pair does not drop it. */
  const start = async (): Promise<void> => {
    const began = epoch;
    const token = await attempt(() => push.token());
    if (!token || epoch !== began) return;
    const done = attempt(() => registrar.register(token));
    registration = done;
    await done;
  };

  push.onTokenChange(() => {
    if (session.current() !== undefined) void start();
  });

  return {
    ...session,
    signIn(tokens: TokenPair) {
      const wasSignedIn = session.current() !== undefined;
      session.signIn(tokens);
      if (!wasSignedIn) {
        epoch += 1;
        void start();
      }
    },
    signOut() {
      const access = session.accessToken();
      const pending = registration;
      registration = undefined;
      epoch += 1;
      session.signOut();
      if (access === undefined || pending === undefined) return;
      // After the registration has settled, so a removal never overtakes the registration it undoes.
      void pending.then(() => attempt(() => registrar.remove(access)));
    },
  };
}
