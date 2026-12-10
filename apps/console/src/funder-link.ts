// I06's "Parent's sign-up link" card (T-1376, REQ-INS-030): one button that asks the API (T-1370) to email the roster's parent one sign-up
// link. The console never sees or sends the address. Finance and admins see the card while wallet.funderLink is on; every answer is one line.
import type { ApiError } from '@zuz/sdk';
import type { MyInstitution, Result } from './api.ts';
import { t, type CopyKey, type Locale } from './i18n.ts';

export type FunderLinkAnswer =
  | { kind: 'sent'; expiresAt: string }
  | { kind: 'link_open'; expiresAt?: string }
  | { kind: 'has_funder' }
  | { kind: 'not_joined' }
  | { kind: 'no_parent_email' }
  | { kind: 'hidden' }
  | { kind: 'error' };

export const FLAG = 'wallet.funderLink';

/** Only finance and admins send; the API refuses every other role, the console just does not offer it. */
export const canSend = (role: MyInstitution['role']): boolean => role === 'finance' || role === 'admin';

/** The card shows for finance and admins while the flag is on (as `institutions.selfServe` is read on the landing page). */
export const showCard = (role: MyInstitution['role'], features: Readonly<Record<string, boolean>>): boolean => canSend(role) && features[FLAG] === true;

/** What an API refusal means for the card; 404 and FEATURE_OFF hide it. */
export function answerOfError(e: ApiError): FunderLinkAnswer {
  const p = e.problem as unknown as Record<string, unknown>;
  const reason = p['reason'];
  const expiresAt = typeof p['expiresAt'] === 'string' ? p['expiresAt'] : undefined;
  if (e.status === 404 || e.code === 'FEATURE_OFF') return { kind: 'hidden' };
  if (e.status === 409 && reason === 'link_open') return { kind: 'link_open', ...(expiresAt ? { expiresAt } : {}) };
  if (e.status === 409 && reason === 'has_funder') return { kind: 'has_funder' };
  if (e.status === 422 && reason === 'not_joined') return { kind: 'not_joined' };
  if (e.status === 422 && reason === 'no_parent_email') return { kind: 'no_parent_email' };
  return { kind: 'error' };
}

const day = (iso: string): string => iso.slice(0, 10);

/** The one line an answer reads as; nothing for a hidden card. */
export function lineOf(a: FunderLinkAnswer, locale: Locale): { text: string; error: boolean } | undefined {
  const line = (key: CopyKey, error: boolean, vars: Record<string, string> = {}) => ({ text: t(key, locale, vars), error });
  switch (a.kind) {
    case 'sent':
      return line('funderLink.sent', false, { date: day(a.expiresAt) });
    case 'link_open':
      // Without a date the API still said a link is open; read the generic line rather than a made-up date.
      return a.expiresAt ? line('funderLink.linkOpen', true, { date: day(a.expiresAt) }) : line('funderLink.error', true);
    case 'has_funder':
      return line('funderLink.hasFunder', true);
    case 'not_joined':
      return line('funderLink.notJoined', true);
    case 'no_parent_email':
      return line('funderLink.noParentEmail', true);
    case 'error':
      return line('funderLink.error', true);
    case 'hidden':
      return undefined;
  }
}

/** One press, one key: kept across a retry of the same press (an answer that did not settle it), new for the next. */
export interface Press {
  memberId: string;
  key: string;
}
export const pressFor = (last: Press | undefined, memberId: string, newKey: () => string): Press => (last && last.memberId === memberId ? last : { memberId, key: newKey() });

/** A press is settled once the API answered; only a failure to answer (`error`) keeps its key for the retry. */
export const settled = (a: FunderLinkAnswer): boolean => a.kind !== 'error';

/** One press's answer. A refusal or a thrown call (network failure, timeout) is `error`, so the button re-enables and the press keeps its key. */
export async function answerOfSend(send: () => Promise<Result<FunderLinkAnswer>>): Promise<FunderLinkAnswer> {
  try {
    const r = await send();
    return r.ok ? r.value : { kind: 'error' };
  } catch {
    return { kind: 'error' };
  }
}
