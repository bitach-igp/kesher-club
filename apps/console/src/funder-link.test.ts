// T-1376 I06 (TST-INS-030 at the screen): each answer of the funder-link route reads as one line with its date; the request carries an
// idempotency key and no address; the card shows for finance and admins with the flag on only; a retry of one press reuses its key.
import { ApiError } from '@zuz/sdk';
import { describe, expect, it } from 'vitest';
import { institutionApi } from './api.ts';
import { answerOfError, answerOfSend, canSend, lineOf, pressFor, settled, showCard, type FunderLinkAnswer } from './funder-link.ts';
import { COPY } from './i18n.ts';

const INST = '01990a52-0000-7000-8000-0000000000a1';
const MEMBER = '01990a52-0000-7000-8000-0000000000b2';
const NEXT = '2026-12-17T10:00:00.000Z';

const problem = (status: number, code: string, extra: Record<string, unknown> = {}) =>
  new ApiError(status, { type: 'about:blank', title: code, status, code, ...extra } as never);
const line = (a: FunderLinkAnswer, locale: 'en' | 'he' = 'en') => lineOf(a, locale)?.text;

describe('T-1376 I06 parent sign-up link', () => {
  it('each answer reads as its line, with the date', () => {
    expect(line({ kind: 'sent', expiresAt: NEXT })).toBe('Sent. The link works until 2026-12-17.');
    expect(line(answerOfError(problem(409, 'IDEMPOTENCY_CONFLICT', { reason: 'link_open', expiresAt: NEXT })))).toBe('A link is already open until 2026-12-17.');
    expect(line(answerOfError(problem(409, 'IDEMPOTENCY_CONFLICT', { reason: 'has_funder' })))).toBe('This student already has a funder.');
    expect(line(answerOfError(problem(422, 'VALIDATION_FAILED', { reason: 'not_joined' })))).toBe('The student has not joined yet.');
    expect(line(answerOfError(problem(422, 'VALIDATION_FAILED', { reason: 'no_parent_email' })))).toBe('The roster has no parent email for this student.');
    expect(line(answerOfError(problem(500, 'INTERNAL')))).toBe(COPY.en['funderLink.error']);
    expect(line(answerOfError(problem(409, 'IDEMPOTENCY_CONFLICT')))).toBe(COPY.en['funderLink.error']);
  });

  it('reads in Hebrew with the same date', () => {
    expect(line({ kind: 'sent', expiresAt: NEXT }, 'he')).toMatch(/2026-12-17/);
    expect(line({ kind: 'link_open', expiresAt: NEXT }, 'he')).toMatch(/2026-12-17/);
  });

  it('a 404 or FEATURE_OFF hides the card and says nothing', () => {
    for (const e of [problem(404, 'NOT_FOUND'), problem(404, 'FEATURE_OFF')]) {
      const a = answerOfError(e);
      expect(a).toEqual({ kind: 'hidden' });
      expect(lineOf(a, 'en')).toBeUndefined();
    }
  });

  it('the request carries a fresh Idempotency-Key and no body or address', async () => {
    const seen: { url: string; method: string | undefined; key: string | null; body: unknown }[] = [];
    const fetchImpl: typeof fetch = async (input, init) => {
      const h = new Headers(init?.headers);
      seen.push({ url: String(input instanceof Request ? input.url : input), method: init?.method, key: h.get('idempotency-key'), body: init?.body });
      return new Response(JSON.stringify({ status: 'sent', expiresAt: NEXT }), { status: 201, headers: { 'content-type': 'application/json' } });
    };
    const api = institutionApi('http://api.test', 'tok', undefined, { fetch: fetchImpl });
    const key = 'press-key-0001';
    expect(await api.sendMemberFunderLink(INST, MEMBER, key)).toEqual({ status: 'sent', expiresAt: NEXT });
    expect(seen).toHaveLength(1);
    expect(seen[0]?.url).toBe(`http://api.test/institutions/${INST}/members/${MEMBER}/funder-link`);
    expect(seen[0]?.method).toBe('POST');
    expect(seen[0]?.key).toBe(key);
    expect(seen[0]?.body ?? undefined).toBeUndefined();
    expect(JSON.stringify(seen[0])).not.toContain('@');
  });

  it('the card shows for finance and admin with the flag on, and for no one else', () => {
    const on = { 'wallet.funderLink': true };
    expect(showCard('finance', on)).toBe(true);
    expect(showCard('admin', on)).toBe(true);
    expect(showCard('staff', on)).toBe(false);
    expect(showCard('finance', { 'wallet.funderLink': false })).toBe(false);
    expect(showCard('admin', {})).toBe(false);
    expect(canSend('staff')).toBe(false);
  });

  it('a retry of one press reuses its key; the next press, or another student, gets a new one', () => {
    let n = 0;
    const newKey = () => `key-${++n}`;
    const first = pressFor(undefined, MEMBER, newKey);
    expect(pressFor(first, MEMBER, newKey)).toBe(first);
    expect(n).toBe(1);
    expect(settled({ kind: 'error' })).toBe(false);
    expect(settled({ kind: 'sent', expiresAt: NEXT })).toBe(true);
    expect(pressFor(undefined, MEMBER, newKey).key).toBe('key-2');
    expect(pressFor(first, 'other-member', newKey).key).toBe('key-3');
  });

  it('a send that throws (no answer) reads as error, so the button re-enables and the press keeps its key', async () => {
    const thrown = await answerOfSend(() => Promise.reject(new Error('network down')));
    expect(thrown).toEqual({ kind: 'error' });
    expect(settled(thrown)).toBe(false);
    expect(await answerOfSend(() => Promise.resolve({ ok: false, code: 'FORBIDDEN' }))).toEqual({ kind: 'error' });
    expect(await answerOfSend(() => Promise.resolve({ ok: true, value: { kind: 'sent', expiresAt: NEXT } }))).toEqual({ kind: 'sent', expiresAt: NEXT });
  });
});
