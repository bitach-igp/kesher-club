// Settings, "My referral code" (T-1137): the member's active code, what every code they have had has brought in (three counts, never a
// person), sharing the code through the platform share sheet (an injected function), and "Get a new code" behind a confirm step. The
// calls are bound over the SDK in `api.ts`. Attribution only: nothing here pays or promises anything, and no copy names a product or
// a reward. While the API answers FEATURE_OFF the screen shows one notice and no control. The code is never logged and never put in
// an error message.
import { errorIs, type MyReferral, type ReferralApi } from '../../src/api.ts';
import { t, type CopyKey, type Locale } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';

/** The platform share sheet (React Native `Share.share`). Resolves when it closes; it may be dismissed. */
export type ShareText = (message: string) => Promise<unknown>;

export interface ReferralState {
  status: 'loading' | 'ready' | 'off' | 'error';
  /** The active code, or null while the member has none. */
  code: string | null;
  signUps: number;
  verified: number;
  firstTransfer: number;
  /** "Get a new code" has been tapped and is waiting for the confirm. */
  confirming: boolean;
  busy: boolean;
  error?: CopyKey | undefined;
  notice?: CopyKey | undefined;
}

export interface ReferralDeps {
  referral: ReferralApi;
  share: ShareText;
  locale?: Locale;
}

export interface ReferralModel {
  store: Store<ReferralState>;
  load(): Promise<void>;
  /** Makes the first code (the same code every time after). */
  make(): Promise<void>;
  /** Opens the share sheet with the code and neutral text. */
  shareCode(): Promise<void>;
  /** "Get a new code": asks first. */
  askRotate(): void;
  cancelRotate(): void;
  /** The confirmed replacement. */
  confirmRotate(): Promise<void>;
}

/** The text the share sheet gets: the code and a neutral line, nothing else (no amount, no reward, no product name). */
export const referralShareMessage = (code: string, locale: Locale): string => t('referral.shareMessage', locale, { code });

export function createReferralModel(deps: ReferralDeps): ReferralModel {
  const locale = deps.locale ?? 'en';
  const store = createStore<ReferralState>({ status: 'loading', code: null, signUps: 0, verified: 0, firstTransfer: 0, confirming: false, busy: false });
  const take = (r: MyReferral) => ({ code: r.code, signUps: r.signUps, verified: r.verified, firstTransfer: r.firstTransfer });
  const fail = (e: unknown, fallback: CopyKey = 'common.error.generic'): void => {
    if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ status: 'off', busy: false, confirming: false, error: undefined, notice: undefined });
    store.patch({ busy: false, confirming: false, error: errorIs(e, { code: 'LIMIT_EXCEEDED' }) ? 'referral.error.tooSoon' : errorIs(e, { status: 503 }) ? 'common.error.unavailable' : fallback });
  };
  return {
    store,

    async load() {
      store.patch({ status: 'loading', error: undefined, notice: undefined });
      try {
        store.patch({ status: 'ready', ...take(await deps.referral.mine()) });
      } catch (e) {
        if (errorIs(e, { code: 'FEATURE_OFF' })) return store.patch({ status: 'off' });
        store.patch({ status: 'error', error: errorIs(e, { status: 503 }) ? 'common.error.unavailable' : 'common.error.generic' });
      }
    },

    async make() {
      store.patch({ busy: true, error: undefined, notice: undefined });
      try {
        store.patch({ busy: false, ...take(await deps.referral.create()) });
      } catch (e) {
        fail(e);
      }
    },

    async shareCode() {
      const code = store.get().code;
      if (!code) return;
      store.patch({ error: undefined });
      try {
        await deps.share(referralShareMessage(code, locale));
      } catch {
        // A dismissed sheet is not an error; a sheet that cannot open leaves the code on screen to read.
        store.patch({ error: 'referral.error.copy' });
      }
    },

    askRotate() {
      if (store.get().code) store.patch({ confirming: true, error: undefined, notice: undefined });
    },

    cancelRotate() {
      store.patch({ confirming: false });
    },

    async confirmRotate() {
      const before = store.get();
      if (!before.confirming || before.busy) return;
      store.patch({ busy: true, error: undefined, notice: undefined });
      try {
        store.patch({ busy: false, confirming: false, notice: 'referral.rotated', ...take(await deps.referral.rotate()) });
      } catch (e) {
        fail(e);
        if (store.get().status === 'off') return;
        // The answer may have been lost after the server rotated (or there was nothing to replace): show what is true now. A code that
        // did change means the replacement happened, so say so instead of an error.
        try {
          const now = take(await deps.referral.mine());
          const replaced = now.code !== null && now.code !== before.code;
          store.patch({ ...now, ...(replaced ? { error: undefined, notice: 'referral.rotated' as const } : {}) });
        } catch {
          // keep the error already shown
        }
      }
    },
  };
}
