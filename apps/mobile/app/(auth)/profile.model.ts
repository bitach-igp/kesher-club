// "Who you are to Israel" (T-1102, over the T-1101 API): a category from the closed list, an optional program and an
// optional statement. A plain model over `createStore`; the screens (sign-up step and Settings) take it.
//
// Rules. Onboarding comes after sign-up and consent and before KYC, and only when `phase1.recipientProfile` is on and
// nothing is stored yet. With the flag off the API answers FEATURE_OFF (404) and the step is skipped without a word: it
// never blocks sign-up. With the flag on there is no skip: a category is required to continue; program and statement are
// optional. A failed read for any other reason is not a reason to trap the member: they can retry or continue.
// The text is the member's own and untrusted: it is held and shown as plain text, kept on a failure, and never echoed
// back in an error (the API names a `field`, never the text). One line only: line breaks, tabs and invisible characters are
// dropped as they are typed, because the API refuses them.
import { errorIs, type RecipientCategory, type RecipientProfile, type RecipientProfileApi } from '../../src/api.ts';
import { safeReturnTo } from '../../src/consent.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import { href, type Router } from '../../src/navigation.ts';

export const PROFILE_HREF = '/(auth)/profile';
export const PROFILE_SETTINGS_HREF = '/settings/profile';
export const PROGRAM_MAX = 80;
export const CONNECTION_MAX = 280;

/** The closed list, in the order shown (T-1101). Each has copy `profile.category.<value>`. */
export const CATEGORIES: readonly RecipientCategory[] = ['soldier', 'lone_soldier', 'yeshiva_student', 'seminary_student', 'university_student', 'rabbi', 'camper', 'volunteer', 'program_participant', 'other'];
export const categoryCopy = (c: RecipientCategory): CopyKey => `profile.category.${c}` as CopyKey;

export type ProfileField = 'category' | 'program' | 'israelConnection';
export type ProfileMode = 'loading' | 'ready' | 'error' | 'unavailable' | 'done';

export interface ProfileState {
  mode: ProfileMode;
  category?: RecipientCategory | undefined;
  program: string;
  israelConnection: string;
  busy: boolean;
  /** The field the API or the form refused, shown as words next to it. */
  problem?: ProfileField | undefined;
  error?: CopyKey | undefined;
  notice?: CopyKey | undefined;
  /** Onboarding: a save failed for a reason that is not the member's input (network, 5xx, no field named), so they may go on without it. */
  canSkip: boolean;
}

export interface ProfileDeps {
  profile: RecipientProfileApi;
  router: Router;
  /** `onboarding` is the step after sign-up; `settings` is a returning member editing. */
  context: 'onboarding' | 'settings';
  /** Where onboarding goes on (validated; never this screen again). */
  returnTo?: string | undefined;
  /** T-1138: onboarding marks the profile step as asked the moment it is shown, so Home never offers it again. */
  gate?: { markSeen(): void } | undefined;
}

export interface ProfileModel {
  store: Store<ProfileState>;
  load(): Promise<void>;
  setCategory(c: RecipientCategory): void;
  setProgram(v: string): void;
  setIsraelConnection(v: string): void;
  /** Characters used in the statement, as the API counts them (code points). */
  count(): number;
  canContinue(): boolean;
  save(): Promise<void>;
  /** Onboarding only, offered when the profile could not be read or a save failed for a reason that is not the member's input: carry on without it. */
  continueWithout(): void;
}

const cleanText = (v: string): string => v.replace(/[\r\n\t\u2028\u2029]+/g, ' ').replace(/[\p{Cc}\p{Cf}]/gu, '');
const chars = (v: string): number => [...v.normalize('NFC')].length;
const cap = (v: string, max: number): string => {
  const out = cleanText(v);
  return chars(out) <= max ? out : [...out].slice(0, max).join('');
};

const nextAfter = (raw: string | undefined): string => {
  const to = safeReturnTo(raw);
  return to.startsWith(PROFILE_HREF) ? '/' : to;
};

const failure = (e: unknown): CopyKey => {
  if (errorIs(e, { status: 503 }) || errorIs(e, { code: 'PROVIDER_UNAVAILABLE' })) return 'common.error.unavailable';
  if (e instanceof TypeError) return 'profile.error.offline';
  return 'profile.error.generic';
};
const isFeatureOff = (e: unknown): boolean => errorIs(e, { code: 'FEATURE_OFF' }) || errorIs(e, { status: 404 });
const fieldOf = (e: unknown): ProfileField | undefined => {
  const f = (e as { problem?: { field?: unknown } } | null)?.problem?.field;
  return f === 'category' || f === 'program' || f === 'israelConnection' ? f : undefined;
};

export function createProfileModel(deps: ProfileDeps): ProfileModel {
  const store = createStore<ProfileState>({ mode: 'loading', program: '', israelConnection: '', busy: false, canSkip: false });
  const onboarding = deps.context === 'onboarding';
  const goOn = () => {
    store.patch({ mode: 'done', busy: false });
    deps.router.replace(nextAfter(deps.returnTo));
  };
  const show = (p: RecipientProfile) => store.patch({ mode: 'ready', category: p.category ?? undefined, program: p.program ?? '', israelConnection: p.israelConnection ?? '', busy: false, problem: undefined, error: undefined });

  return {
    store,

    async load() {
      if (onboarding) deps.gate?.markSeen();
      store.patch({ mode: 'loading', error: undefined, problem: undefined });
      try {
        const p = await deps.profile.get();
        // A returning member passing through the step again has nothing to answer.
        if (onboarding && p.category !== null) return goOn();
        show(p);
      } catch (e) {
        if (isFeatureOff(e)) return onboarding ? goOn() : store.patch({ mode: 'unavailable' });
        store.patch({ mode: 'error', error: failure(e) });
      }
    },

    setCategory(category) {
      if (store.get().busy) return;
      store.patch({ category, problem: undefined, error: undefined, notice: undefined });
    },
    setProgram(v) {
      store.patch({ program: cap(v, PROGRAM_MAX), problem: undefined, error: undefined, notice: undefined });
    },
    setIsraelConnection(v) {
      store.patch({ israelConnection: cap(v, CONNECTION_MAX), problem: undefined, error: undefined, notice: undefined });
    },
    count: () => chars(store.get().israelConnection),

    canContinue() {
      const s = store.get();
      return s.mode === 'ready' && !s.busy && s.category !== undefined;
    },

    async save() {
      const s = store.get();
      if (s.mode !== 'ready' || s.busy) return;
      if (s.category === undefined) return store.patch({ problem: 'category' });
      store.patch({ busy: true, error: undefined, problem: undefined, notice: undefined, canSkip: false });
      try {
        const saved = await deps.profile.set({ category: s.category, program: s.program.trim() || null, israelConnection: s.israelConnection.trim() || null });
        if (onboarding) return goOn();
        show(saved);
        store.patch({ notice: 'profile.saved' });
      } catch (e) {
        // What was typed stays in the store for the retry.
        if (isFeatureOff(e)) return onboarding ? goOn() : store.patch({ busy: false, mode: 'unavailable' });
        const problem = errorIs(e, { code: 'VALIDATION_FAILED' }) ? fieldOf(e) : undefined;
        // A refused field is the member's to fix; anything else (offline, 5xx, a 422 naming no field) must not trap sign-up.
        store.patch(problem ? { busy: false, problem } : { busy: false, error: failure(e), canSkip: onboarding });
      }
    },

    continueWithout() {
      const s = store.get();
      if (onboarding && (s.mode === 'error' || (s.mode === 'ready' && s.canSkip))) goOn();
    },
  };
}

/**
 * After sign-up and consent, before KYC: does this member still owe their profile? Only when the API can say so (flag
 * on, nothing stored). Any other answer, offline included, lets them carry on: this step never blocks sign-up.
 * Returns whether it routed.
 */
export async function routeIfProfileUnset(deps: { profile: Pick<RecipientProfileApi, 'get'>; router: Router }, returnTo: string): Promise<boolean> {
  try {
    const p = await deps.profile.get();
    if (p.category !== null) return false;
  } catch {
    return false;
  }
  deps.router.replace(href(PROFILE_HREF, { returnTo }));
  return true;
}
