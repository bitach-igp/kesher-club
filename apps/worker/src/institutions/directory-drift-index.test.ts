// T-1119 the drift sweep's resume index (REQ-AUTH-008), on the PGlite schema built from every migration: (1) audit/0003 adds a partial
// index on audit.entry (seq) whose predicate is the resume scan's own filter; (2) on a loaded table the scan's select, as directory-drift.ts
// runs it (the source bound as a parameter), plans through that index; (3) the index changes no grant on the insert-only table.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, type TestDatabase } from '@zuz/api/test-db';

let db: TestDatabase;
const AT = '2026-12-07T10:00:00Z';

beforeAll(async () => {
  db = await createTestDatabase();
  // A loaded table, in one statement: 3000 rows of another action, 300 deprovisions of another source and 5 drift removals.
  await db.query(
    `insert into audit.entry (id, actor_id, actor_role, action, subject, reason, payload, at, prev_hash, hash)
     select gen_random_uuid(), gen_random_uuid(), 'system',
            case when i <= 3000 then 'flag.flip' else 'institution.staff.deprovision' end,
            gen_random_uuid()::text, 'test',
            case when i <= 3000 then '{}'::jsonb
                 else jsonb_build_object('source', case when i <= 3300 then 'scim' else 'drift' end, 'institutionId', gen_random_uuid(), 'eventId', 'e' || i) end,
            $1::timestamptz, case when i = 1 then 'genesis' else 'h' || (i - 1) end, 'h' || i
       from generate_series(1, 3305) as i`,
    [AT],
  );
  await db.query('analyze audit.entry');
}, 60_000);
afterAll(async () => db?.close());

describe('T-1119 drift resume index', () => {
  it('(1) exists as a partial btree on seq with the scan predicate', async () => {
    const r = await db.query<{ indexdef: string }>(`select indexdef from pg_indexes where schemaname = 'audit' and tablename = 'entry' and indexname = 'entry_drift_resume_idx'`);
    expect(r.rows).toHaveLength(1);
    const def = r.rows[0]!.indexdef;
    expect(def).toContain('USING btree (seq)');
    expect(def).toContain(`(action = 'institution.staff.deprovision'::text)`);
    expect(def).toContain(`((payload ->> 'source'::text) = 'drift'::text)`);
  });

  it('(2) the resume select, with its parameters bound, plans through the index', async () => {
    const plan = await db.query<{ 'QUERY PLAN': string }>(
      `explain select a.seq, a.subject, a.payload from audit.entry a
        where a.action = 'institution.staff.deprovision' and a.payload->>'source' = $1 and a.seq > $2 and ($3::bigint is null or a.seq <= $3::bigint)
          and not exists (select 1 from ops.workflow_marker m where m.subject_id = a.subject::uuid
                and m.kind in ('deprovision_finished:' || (a.payload->>'institutionId') || ':' || encode(sha256(convert_to(a.payload->>'eventId', 'UTF8')), 'hex'),
                               'deprovision_abandoned:' || (a.payload->>'institutionId') || ':' || encode(sha256(convert_to(a.payload->>'eventId', 'UTF8')), 'hex')))
        order by a.seq limit $4`,
      ['drift', 0, null, 100],
    );
    const text = plan.rows.map((x) => x['QUERY PLAN']).join('\n');
    expect(text).toContain('entry_drift_resume_idx');
    expect(text).not.toMatch(/Seq Scan on entry/);
  });

  it('(3) changes no grant: club_app keeps select and insert only on audit.entry', async () => {
    const r = await db.query<{ privilege_type: string }>(
      `select privilege_type from information_schema.role_table_grants where grantee = 'club_app' and table_schema = 'audit' and table_name = 'entry' order by 1`,
    );
    expect(r.rows.map((x) => x.privilege_type)).toEqual(['INSERT', 'SELECT']);
  });
});
