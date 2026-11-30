// Referral codes (T-1110, T-1137): every code, active or revoked, with how many its ambassador has signed up, how many hold an approved T1 identity check and how
// many have a settled first send. Counts only: the people who signed up are never listed, and nothing here is a payout, a tier or a
// promise (compensation is T-1111). A member can replace their code once a day; a revoked code stays listed and the counts are the
// ambassador's totals across every code they have had. Any signed-in staff member may read it. It answers "off" while growth.referral is off.
import { AdminDataError } from '../../src/data/types.ts';
import { getAdminData } from '../../src/data/index.ts';

export default async function ReferralsPage({ searchParams }: { searchParams: Promise<Record<string, string | string[] | undefined>> }) {
  const sp = await searchParams;
  const cursor = typeof sp['cursor'] === 'string' ? sp['cursor'] : undefined;
  let page: Awaited<ReturnType<Awaited<ReturnType<typeof getAdminData>>['listReferrals']>> | undefined;
  try {
    page = await (await getAdminData()).listReferrals(cursor);
  } catch (e) {
    if (!(e instanceof AdminDataError && (e.code === 'UNAVAILABLE' || e.code === 'INVALID'))) throw e;
  }
  return (
    <>
      <h1>Referral codes</h1>
      <p className="muted">One active code per ambassador; a replaced code stays listed as revoked and its sign-ups still count. Counts are the ambassador's totals across every code they have had. The counts are all anyone sees: no name, phone, amount or id of a person who signed up. Attribution only; nothing is paid or promised.</p>
      {page === undefined ? (
        <p className="tag" role="status">
          Referral codes are off, or the page you asked for is no longer there.
        </p>
      ) : (
        <>
          <table>
            <thead>
              <tr>
                <th>Code</th>
                <th>Ambassador</th>
                <th>Made</th>
                <th>Status</th>
                <th>Sign-ups</th>
                <th>Passed T1</th>
                <th>First transfer</th>
              </tr>
            </thead>
            <tbody>
              {page.items.map((r) => (
                <tr key={r.code} data-testid={`referral-${r.code}`}>
                  <td>
                    <code>{r.code}</code>
                  </td>
                  <td>
                    <a href={`/customers/${encodeURIComponent(r.ambassadorPartyId)}`}>{r.ambassadorPartyId}</a>
                  </td>
                  <td>{r.createdAt.slice(0, 10)}</td>
                  <td data-testid={`referral-status-${r.code}`}>{r.status === 'revoked' ? `Revoked${r.revokedAt ? ` ${r.revokedAt.slice(0, 10)}` : ''}` : 'Active'}</td>
                  <td>{r.signUps}</td>
                  <td>{r.verified}</td>
                  <td>{r.firstTransfer}</td>
                </tr>
              ))}
              {page.items.length === 0 ? (
                <tr>
                  <td colSpan={7} className="muted">
                    No codes yet.
                  </td>
                </tr>
              ) : null}
            </tbody>
          </table>
          {page.nextCursor ? <a href={`/referrals?cursor=${encodeURIComponent(page.nextCursor)}`}>Older codes</a> : null}
        </>
      )}
    </>
  );
}
