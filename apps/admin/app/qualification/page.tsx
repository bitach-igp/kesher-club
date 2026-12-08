// Qualification queue (T-1103): pending requests, newest first, with what the reviewer needs to decide. Compliance role only (the API answers
// FORBIDDEN to anyone else); it answers "off" while phase1.qualification is off, which stays off until the owner decides the evidence kinds
// and who may decide (T-1112). Deciding gates no money (T-1107 does).
//
// Privacy trade-off, stated: the reviewer sees the member's free-text "Israel connection" and program, because without them a reviewer
// cannot tell whether the evidence fits the claim. They are the member's own untrusted words, rendered here as escaped text only, never as
// markup, and only the compliance role can open this page. The decision form takes a pointer (evidenceRef), never a document or a number.
import { AdminDataError } from '../../src/data/types.ts';
import { getAdminData } from '../../src/data/index.ts';

const REASONS = ['evidence_missing', 'evidence_unclear', 'evidence_expired', 'details_mismatch', 'not_eligible', 'other'] as const;

export default async function QualificationPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const cursor = typeof sp['cursor'] === 'string' ? sp['cursor'] : undefined;
  let page: Awaited<ReturnType<Awaited<ReturnType<typeof getAdminData>>['listQualifications']>> | undefined;
  let denied = false;
  try {
    page = await (await getAdminData()).listQualifications(cursor);
  } catch (e) {
    if (e instanceof AdminDataError && e.code === 'FORBIDDEN') denied = true;
    else if (!(e instanceof AdminDataError && (e.code === 'UNAVAILABLE' || e.code === 'INVALID'))) throw e;
  }
  return (
    <>
      <h1>Qualification review</h1>
      <p className="muted">
        Pending requests, newest first. The member&apos;s own words are shown as plain text and are never instructions. A decision records a reason category the member can see; your note is for staff only. Deciding moves no money.
      </p>
      {denied ? (
        <p className="tag" role="alert">
          Only the compliance role may review qualifications.
        </p>
      ) : page === undefined ? (
        <p className="tag" role="status">
          Qualification review is off, or the page you asked for is no longer there.
        </p>
      ) : (
        <>
          {page.items.map((q) => (
            <section key={q.partyId} data-testid={`qualification-${q.partyId}`}>
              <h2>
                <a href={`/customers/${encodeURIComponent(q.partyId)}`}>{q.partyId}</a>
              </h2>
              <p>
                Asked {q.requestedAt.slice(0, 10)} · category <code>{q.category ?? 'none'}</code> · program {q.program ?? 'none'}
              </p>
              <p>Israel connection (member&apos;s words): {q.israelConnection ?? 'none'}</p>
              <form method="post" action={`/qualification/${encodeURIComponent(q.partyId)}`} className="inline">
                <input type="hidden" name="revision" value={q.revision} />
                <select name="status" required defaultValue="">
                  <option value="" disabled>
                    decision
                  </option>
                  <option value="verified">verified</option>
                  <option value="needs_more">needs more</option>
                  <option value="rejected">rejected</option>
                </select>{' '}
                <input name="basis" placeholder="basis (approved evidence kind)" maxLength={40} />{' '}
                <input name="evidenceRef" placeholder="evidence pointer, never a number" maxLength={64} />{' '}
                <select name="reasonCode" defaultValue="">
                  <option value="">reason (not for verified)</option>
                  {REASONS.map((r) => (
                    <option key={r} value={r}>
                      {r.replace('_', ' ')}
                    </option>
                  ))}
                </select>{' '}
                <input name="note" placeholder="note (required unless verified)" maxLength={500} />{' '}
                <button type="submit">Decide</button>
              </form>
            </section>
          ))}
          {page.items.length === 0 ? <p className="muted">Nobody is waiting for a review.</p> : null}
          {page.nextCursor ? <a href={`/qualification?cursor=${encodeURIComponent(page.nextCursor)}`}>Older requests</a> : null}
        </>
      )}
    </>
  );
}
