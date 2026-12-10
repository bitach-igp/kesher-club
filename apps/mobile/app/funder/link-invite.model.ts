// The funder's free invite (T-1375, REQ-WAL-015): a name and a phone or an email, then Send. No plan, no card and no
// billing call: the invite only lets the member choose this funder later, and moves no money. One idempotency key per
// intent, reused on a retry (a lost answer, a 429) and dropped on success or when the form changes. Below the form, the
// caller's open invites with Cancel, which changes the row only after the answer.
import { errorIs, type FundingLinkApi } from '../../src/api.ts';
import type { CopyKey } from '../../src/i18n.ts';
import { createStore, type Store } from '../../src/model.ts';
import type { Router } from '../../src/navigation.ts';
import { checkForm, type ContactKind, type InviteForm } from './invite.model.ts';

export type { ContactKind };

export interface LinkInviteRow {
  id: string;
  memberName: string;
  /** Masked by the API; shown as given. */
  contact: string;
  expiresAt: string;
}

export interface LinkInviteState {
  mode: 'loading' | 'ready' | 'error';
  form: InviteForm;
  open: LinkInviteRow[];
  /** The key of the attempt in flight or being retried; a changed form starts a new attempt. */
  attemptKey?: string | undefined;
  busy: boolean;
  problems: CopyKey[];
  error?: CopyKey | undefined;
  notice?: CopyKey | undefined;
  /** 403 FORBIDDEN: not T1-verified; the screen offers a button to /kyc and keeps the form. */
  needsVerify: boolean;
}

export interface LinkInviteDeps {
  links: Pick<FundingLinkApi, 'invite' | 'invites' | 'cancel'>;
  router: Router;
  newKey: () => string;
}

const emptyForm = (kind: ContactKind): InviteForm => ({ memberName: '', kind, contact: kind === 'phone' ? '+972' : '' });

/** The answers the screen reads as sentences; 422 is a field error and is handled in `send`. */
export function problemFor(e: unknown): CopyKey {
  if (errorIs(e, { code: 'FEATURE_OFF' })) return 'link.off';
  if (errorIs(e, { status: 409 }) || errorIs(e, { code: 'IDEMPOTENCY_CONFLICT' })) return 'linkInvite.openExists';
  if (errorIs(e, { code: 'RATE_LIMITED' }) || errorIs(e, { status: 429 })) return 'linkInvite.rateLimited';
  if (errorIs(e, { status: 503 })) return 'common.error.unavailable';
  return 'common.error.generic';
}

export interface LinkInviteModel {
  store: Store<LinkInviteState>;
  load(): Promise<void>;
  setForm(patch: Partial<InviteForm>): void;
  send(): Promise<void>;
  cancel(id: string): Promise<void>;
  verify(): void;
}

export function createLinkInviteModel(deps: LinkInviteDeps): LinkInviteModel {
  const store = createStore<LinkInviteState>({ mode: 'loading', form: emptyForm('phone'), open: [], busy: false, problems: [], needsVerify: false });
  const refresh = async () => {
    const { items } = await deps.links.invites();
    store.patch({ open: items.filter((i) => i.status === 'open').map((i) => ({ id: i.id, memberName: i.memberName, contact: i.contact, expiresAt: i.expiresAt })) });
  };
  return {
    store,

    async load() {
      store.patch({ mode: 'loading', error: undefined });
      try {
        await refresh();
        store.patch({ mode: 'ready' });
      } catch (e) {
        store.patch({ mode: 'error', error: problemFor(e) });
      }
    },

    setForm(patch) {
      const s = store.get();
      const form = { ...s.form, ...patch };
      if (patch.kind && patch.kind !== s.form.kind) form.contact = emptyForm(patch.kind).contact;
      store.patch({ form, attemptKey: undefined, problems: [], error: undefined, notice: undefined, needsVerify: false });
    },

    async send() {
      const s = store.get();
      if (s.busy) return;
      const checked = checkForm(s.form);
      if (!checked.ok) return store.patch({ problems: checked.problems });
      const key = s.attemptKey ?? deps.newKey();
      store.patch({ busy: true, attemptKey: key, problems: [], error: undefined, notice: undefined, needsVerify: false });
      try {
        await deps.links.invite(checked.body, key);
        store.patch({ busy: false, attemptKey: undefined, form: emptyForm(s.form.kind), notice: 'linkInvite.sent' });
        await refresh().catch(() => undefined);
      } catch (e) {
        // The key stays on every refusal: a retry is the same intent; a changed form drops it.
        if (errorIs(e, { code: 'FORBIDDEN' }) || errorIs(e, { status: 403 })) return store.patch({ busy: false, needsVerify: true, error: 'linkInvite.verify' });
        if (errorIs(e, { status: 422 }) || errorIs(e, { code: 'VALIDATION_FAILED' })) {
          return store.patch({ busy: false, problems: [s.form.kind === 'phone' ? 'funder.invite.phone.invalid' : 'funder.invite.email.invalid'] });
        }
        const error = problemFor(e);
        store.patch({ busy: false, error });
        // The open invite the line points to belongs in the list; best effort, as after a success.
        if (error === 'linkInvite.openExists') await refresh().catch(() => undefined);
      }
    },

    async cancel(id) {
      if (store.get().busy) return;
      store.patch({ busy: true, error: undefined, notice: undefined });
      try {
        await deps.links.cancel(id);
        store.patch({ busy: false, open: store.get().open.filter((r) => r.id !== id) });
      } catch (e) {
        // 409: already decided or expired; the list says what it is now.
        await refresh().catch(() => undefined);
        store.patch({ busy: false, ...(errorIs(e, { status: 409 }) ? {} : { error: problemFor(e) }) });
      }
    },

    verify() {
      deps.router.push('/kyc');
    },
  };
}
