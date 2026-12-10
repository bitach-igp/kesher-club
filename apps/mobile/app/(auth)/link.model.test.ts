// T-1373 TST-WAL-015, TST-INS-030: the funding-link screen's model. Signed out asks to sign in and keeps the token; both kinds
// open with the names from the preview; accept sends one key, reused on retry; 409, 422, 403 and FEATURE_OFF map to modes; an
// institution's link for someone not yet verified reads verify, never accepts, and pushes /kyc; a malformed token never calls.
import { describe, expect, it } from 'vitest';
import type { FundingLinkApi } from '../../src/api.ts';
import { createLinkModel } from './link.model.ts';

type Preview = Awaited<ReturnType<FundingLinkApi['preview']>>;
const problem = (code: string, status: number) => Object.assign(new Error(code), { code, status });
const funder = (over: Partial<Preview> = {}): Preview => ({ kind: 'from_funder', funderName: 'Ben E.', memberName: 'Dana', status: 'open', expiresAt: '2026-12-20T00:00:00Z', ...over });
const institution = (over: Partial<Preview> = {}): Preview => ({ kind: 'from_institution', institutionName: 'Yeshiva Or', memberName: 'Dana E.', status: 'open', expiresAt: '2026-12-20T00:00:00Z', ...over });
const TOKEN = 'tok-1234567890abcdef';

function setup(opts: { signedIn?: boolean; previews?: (Preview | Error)[]; accepts?: Error[]; token?: string | undefined } = {}) {
  const calls: string[] = [];
  const routed: string[] = [];
  const previews = [...(opts.previews ?? [funder()])];
  const accepts = [...(opts.accepts ?? [])];
  let n = 0;
  const api: Pick<FundingLinkApi, 'preview' | 'accept'> = {
    async preview(token) {
      calls.push(`preview:${token}`);
      const next = previews.length > 1 ? previews.shift()! : previews[0]!;
      if (next instanceof Error) throw next;
      return next;
    },
    async accept(token, key) {
      calls.push(`accept:${token}:${key}`);
      const next = accepts.shift();
      if (next) throw next;
      return {} as Awaited<ReturnType<FundingLinkApi['accept']>>;
    },
  };
  const router = { push: (h: string) => void routed.push(`push:${h}`), replace: (h: string) => void routed.push(`replace:${h}`), back: () => undefined };
  const model = createLinkModel({ api, router, token: 'token' in opts ? opts.token : TOKEN, signedIn: () => opts.signedIn ?? true, newKey: () => `key-${++n}-0123456789` });
  return { model, calls, routed };
}
const modeOf = (m: ReturnType<typeof setup>['model']) => m.store.get().mode;

describe('T-1373 the funding link screen model', () => {
  it('signed out asks to sign in without a call and keeps the token for the way back', async () => {
    const { model, calls, routed } = setup({ signedIn: false });
    await model.load();
    expect(modeOf(model)).toBe('signin');
    model.signIn();
    expect([calls, routed]).toEqual([[], ['push:/sign-in']]);
    expect(JSON.stringify(routed)).not.toContain(TOKEN);
  });

  it('a funder link opens with the funder name; an institution link with the institution and member names', async () => {
    const a = setup();
    await a.model.load();
    expect(a.model.store.get()).toMatchObject({ mode: 'open', kind: 'from_funder', funderName: 'Ben E.' });
    const b = setup({ previews: [institution()] });
    await b.model.load();
    expect(b.model.store.get()).toMatchObject({ mode: 'open', kind: 'from_institution', institutionName: 'Yeshiva Or', memberName: 'Dana E.' });
  });

  it('accept, then a retry after a network error, sends the same key; done goes to Settings, Funding links', async () => {
    const { model, calls, routed } = setup({ accepts: [new TypeError('offline')] });
    await model.load();
    await model.accept();
    expect([modeOf(model), model.store.get().error, routed]).toEqual(['open', 'common.error.generic', []]);
    await model.accept();
    const keys = calls.filter((c) => c.startsWith('accept')).map((c) => c.split(':')[2]);
    expect(keys).toEqual(['key-1-0123456789', 'key-1-0123456789']);
    expect([modeOf(model), routed]).toEqual(['done', ['replace:/settings/funding-links']]);
  });

  it('a double tap is one request', async () => {
    const { model, calls } = setup();
    await model.load();
    await Promise.all([model.accept(), model.accept()]);
    expect(calls.filter((c) => c.startsWith('accept'))).toHaveLength(1);
  });

  it('409 reads used or expired, 422 reads own, 403 reads verify, FEATURE_OFF reads off', async () => {
    const used = setup({ accepts: [problem('IDEMPOTENCY_CONFLICT', 409)] });
    await used.model.load();
    await used.model.accept();
    expect(modeOf(used.model)).toBe('used');
    const late = setup({ previews: [funder(), funder({ status: 'expired' })], accepts: [problem('IDEMPOTENCY_CONFLICT', 409)] });
    await late.model.load();
    await late.model.accept();
    expect(modeOf(late.model)).toBe('expired');
    const own = setup({ accepts: [problem('VALIDATION_FAILED', 422)] });
    await own.model.load();
    await own.model.accept();
    expect(modeOf(own.model)).toBe('own');
    const forbidden = setup({ accepts: [problem('FORBIDDEN', 403)] });
    await forbidden.model.load();
    await forbidden.model.accept();
    expect(modeOf(forbidden.model)).toBe('verify');
    const off = setup({ accepts: [problem('FEATURE_OFF', 404)] });
    await off.model.load();
    await off.model.accept();
    expect(modeOf(off.model)).toBe('off');
    const gone = setup({ accepts: [problem('NOT_FOUND', 404)] });
    await gone.model.load();
    await gone.model.accept();
    expect([modeOf(gone.model), gone.model.store.get().error]).toEqual(['error', 'link.error']);

    const offAtPreview = setup({ previews: [problem('FEATURE_OFF', 404)] });
    await offAtPreview.model.load();
    expect(modeOf(offAtPreview.model)).toBe('off');
  });

  it('previews that are already accepted or expired read used or expired without an accept', async () => {
    const a = setup({ previews: [funder({ status: 'accepted' })] });
    await a.model.load();
    const b = setup({ previews: [funder({ status: 'expired' })] });
    await b.model.load();
    await b.model.accept();
    expect([modeOf(a.model), modeOf(b.model), b.calls.some((c) => c.startsWith('accept'))]).toEqual(['used', 'expired', false]);
  });

  it('an institution link needing verification reads verify, never accepts, and its button pushes /kyc; coming back reads it again', async () => {
    const { model, calls, routed } = setup({ previews: [institution({ needsVerification: true }), institution({ needsVerification: false })] });
    await model.load();
    expect(modeOf(model)).toBe('verify');
    await model.accept();
    expect(calls.some((c) => c.startsWith('accept'))).toBe(false);
    model.verify();
    expect(routed).toEqual(['push:/kyc']);
    await model.resume();
    expect(calls.filter((c) => c === `preview:${TOKEN}`)).toHaveLength(2);
    expect(modeOf(model)).toBe('open');
  });

  it('resume() works detached from the model and reads the link again with the same token', async () => {
    const { model, calls } = setup({ previews: [institution({ needsVerification: true }), institution({ needsVerification: false })] });
    await model.load();
    const { resume } = model;
    await resume();
    expect(calls).toEqual([`preview:${TOKEN}`, `preview:${TOKEN}`]);
    expect(modeOf(model)).toBe('open');
  });

  it('a 422 on accept after a from_institution preview keeps the kind and reads own', async () => {
    const { model } = setup({ previews: [institution()], accepts: [problem('VALIDATION_FAILED', 422)] });
    await model.load();
    await model.accept();
    expect(model.store.get()).toMatchObject({ kind: 'from_institution', mode: 'own' });
  });

  it('a malformed or missing token never calls the API', async () => {
    for (const token of [undefined, '', 'short', 'a b c d e f g h', '../../etc/passwd', 'x'.repeat(15), 'x'.repeat(65), 'x'.repeat(300)]) {
      const { model, calls } = setup({ token });
      await model.load();
      await model.accept();
      expect([modeOf(model), model.store.get().error, calls], String(token)).toEqual(['error', 'link.error', []]);
    }
  });
});
