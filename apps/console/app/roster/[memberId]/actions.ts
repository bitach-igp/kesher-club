'use server';
// I06 server action (T-1376): send the roster's parent one sign-up link, as the signed-in finance or admin staff member.
// The answer is data the card reads, not a thrown error; the address is never in the request or the answer.
import { ApiError } from '@zuz/sdk';
import type { Result } from '../../../src/api.ts';
import { answerOfError, canSend, type FunderLinkAnswer } from '../../../src/funder-link.ts';
import { asStaff, requestContext } from '../../../src/request.ts';

export async function sendFunderLink(memberId: string, idempotencyKey: string): Promise<Result<FunderLinkAnswer>> {
  const { landing } = await requestContext();
  if (landing.kind !== 'dashboard') return { ok: false, code: 'UNAUTHENTICATED' };
  if (!canSend(landing.role)) return { ok: false, code: 'FORBIDDEN' };
  return asStaff(async (api, id): Promise<FunderLinkAnswer> => {
    try {
      const sent = await api.sendMemberFunderLink(id, memberId, idempotencyKey);
      return { kind: 'sent', expiresAt: sent.expiresAt };
    } catch (e) {
      if (e instanceof ApiError) return answerOfError(e);
      throw e;
    }
  });
}
