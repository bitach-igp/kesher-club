// CrowdedHostedFunding (T-1452, REQ-WAL-002, REQ-WAL-003): one funding binding that pays each hosted load into the chapter of its
// per-diem owner (`o:<chapter>:<contact>`) and reads a load by the chapter in its id, over FakeCrowded behind an injected fetch.
// R1 the port's contract, R2 routing, R3 non-owner refs, R4 load ids, R5 restart, R6 one key one chapter (two routers, one ledger),
// R6b chapter-scoped keys, R7 the shape, R8 no personal data. All data is made up (example.test, 555 numbers, 203.0.113.0/24).
import { describe, expect, it } from 'vitest';
import { money, type Money } from '@zuz/domain';
import { FundingSimulator, isFundingAccountPort, isFundingCreditPort, isMemberAccountPort, isMemberSubAccountPort, isMirrorPort, type FundingPort, type Load } from '@zuz/ports';
import { fundingContract } from '@zuz/ports/contracts';
import { CrowdedClient } from './client.ts';
import { FakeCrowded } from './fake-crowded.ts';
import { CrowdedHostedFunding, type CrowdedHostedFundingOptions } from './hosted-funding.ts';
import { InMemoryKeyLedger } from './institution-banking.ts';
import { CrowdedPerDiemAccounts } from './per-diem-accounts.ts';

const TOKEN = 'crowded_test_token_not_a_secret';
const BASE = 'https://sandbox.fake.invalid/api/v1';
const MAC_KEY = 'test-only-mac-key-not-a-secret-0123456789';
const IP = '203.0.113.7';
const amount = money(10_000n, 'USD');
const hosted = { payerIp: IP, userConsented: true } as const;
const DIFFERENT = 'The idempotency key was used with different input';
const NOT_OWNER = 'customerId must name a per-diem owner';

/** An in-memory ledger that remembers every key and entry it was given. */
class RecordingLedger extends InMemoryKeyLedger {
  readonly store = new Map<string, unknown>();
  override async put(key: string, entry: { body: string; result: unknown }) {
    this.store.set(key, entry);
    return super.put(key, entry);
  }
  override async putIfAbsent(key: string, entry: { body: string; result: unknown }) {
    const stored = await super.putIfAbsent(key, entry);
    if (stored) this.store.set(key, entry);
    return stored;
  }
  get keys(): string[] {
    return [...this.store.keys()];
  }
}

function world(over: { wrap?: (real: typeof globalThis.fetch, chapters: { A: string; B: string }) => typeof globalThis.fetch } = {}) {
  const clock = { t: new Date('2026-11-03T09:00:00Z') };
  const fake = new FakeCrowded({ token: TOKEN, pageSize: 2, now: () => clock.t });
  fake.autoSettlePendingBook = true;
  const A = fake.seedChapter('Home A');
  const B = fake.seedChapter('Home B');
  const client = new CrowdedClient({ baseUrl: BASE, token: TOKEN, fetch: over.wrap ? over.wrap(fake.fetch, { A, B }) : fake.fetch });
  const ledger = new RecordingLedger();
  const perDiem = new CrowdedPerDiemAccounts({ client, hmacKey: MAC_KEY, ledger: new InMemoryKeyLedger(), now: () => clock.t });
  const opts = (more: Partial<CrowdedHostedFundingOptions> = {}): CrowdedHostedFundingOptions => ({ client, hmacKey: MAC_KEY, ledger, achHoldDays: 3, redirectHosts: ['app.example'], now: () => clock.t, ...more });
  const router = (more: Partial<CrowdedHostedFundingOptions> = {}) => new CrowdedHostedFunding(opts(more));
  let n = 0;
  /** A per-diem owner made the real way in the given home chapter: its `o:<chapter>:<contact>` ref. */
  const owner = async (chapter: string): Promise<string> => {
    n++;
    const r = await perDiem.openAccount({ subjectId: `enrol-${n}`, homeRef: `h:${chapter}`, owner: { firstName: 'Dovid', lastName: 'Levi', email: `s${n}@example.test`, mobile: `+1415555${1000 + n}`, dateOfBirth: '2004-04-17' } }, `open-key-${String(n).padStart(4, '0')}`);
    return r.ownerRef;
  };
  return { fake, A, B, client, ledger, opts, router, owner, r: router() };
}
type World = ReturnType<typeof world>;

const start = (r: CrowdedHostedFunding, customerId: string, key: string, extra: Record<string, unknown> = {}) => r.createLoad({ customerId, method: 'hosted', amount, hosted, ...extra } as never, key);
const intentOf = (l: Load | string): string => (typeof l === 'string' ? l : l.loadId).split(':')[2]!;
const callsTo = (w: World, chapter: string, from = 0) => w.fake.calls.slice(from).filter((c) => c.path.includes(`/chapters/${chapter}/`));
const attempt = async <T>(p: Promise<T>): Promise<T | Error> => p.then((v) => v, (e: unknown) => e as Error);

/** R1: hosted cases go to the router (the contract's customers mapped to owners in chapter A); the rest to the port's simulator. */
class RouterPlusSim implements FundingPort {
  readonly sim = new FundingSimulator();
  readonly w = world();
  private readonly owners = new Map<string, string>();
  private async ownerOf(customerId: string): Promise<string> {
    if (!this.owners.has(customerId)) this.owners.set(customerId, await this.w.owner(this.w.A));
    return this.owners.get(customerId)!;
  }
  createLoad: FundingPort['createLoad'] = async (input, key) => (input.method === 'hosted' ? this.w.r.createLoad({ ...input, customerId: await this.ownerOf(input.customerId) }, key) : this.sim.createLoad(input, key));
  getLoad: FundingPort['getLoad'] = (id) => (id.startsWith('crowded:') ? this.w.r.getLoad(id) : this.sim.getLoad(id));
  refund: FundingPort['refund'] = (i, k) => (i.loadId.startsWith('crowded:') ? this.w.r.refund(i, k) : this.sim.refund(i, k));
  getRefund: FundingPort['getRefund'] = (id) => this.sim.getRefund(id);
  parseWebhook: FundingPort['parseWebhook'] = (hd, body) => this.sim.parseWebhook(hd, body);
}
const failedIn = async (port: FundingPort, state: 'failed' | 'returned', amt: Money): Promise<string> => {
  const p = port as RouterPlusSim;
  const l = await p.createLoad({ customerId: `cust-${state}`, method: 'hosted', amount: amt, hosted }, `unrefundable-${state}-${p.w.fake.calls.length}`);
  const pay = p.w.fake.payIntent(`${p.w.A}:-:${intentOf(l)}`, 'ach');
  if (state === 'failed') p.w.fake.fail(pay);
  else {
    p.w.fake.settle(pay);
    p.w.fake.returnPayment(pay);
  }
  return l.loadId;
};

fundingContract('crowded hosted router (fake) with the simulator for the other methods', () => new RouterPlusSim(), {
  unrefundable: { loadIn: failedIn, refundRequests: (port) => (port as RouterPlusSim).w.fake.calls.filter((c) => /refund/i.test(c.path)).length },
  lostRefund: { skip: 'Crowded refunds are not built (T-0706); the adapter has never made one, and T-0706 supplies this harness' },
  goodPaymentMethod: 'pm_card_ok',
  declinedPaymentMethod: 'pm_declined',
  outagePaymentMethod: 'pm_outage',
  achPaymentMethod: 'pm_bank_ok',
  succeededWebhook: async (port, id) => (port as RouterPlusSim).sim.webhookFor(id, 'succeeded'),
  norefundPaymentMethod: 'pm_norefund',
  hosted: true,
});

describe('CrowdedHostedFunding (T-1452, TST-WAL-002, TST-WAL-003)', () => {
  it('R2: each hosted load pays into the chapter of its owner and is read back from that chapter only', async () => {
    const w = world();
    const [oa, ob] = [await w.owner(w.A), await w.owner(w.B)];
    const [la, lb] = [await start(w.r, oa, 'key-owner-in-a'), await start(w.r, ob, 'key-owner-in-b')];
    expect(la.loadId).toBe(`crowded:${w.A}:${intentOf(la)}`);
    expect(lb.loadId).toBe(`crowded:${w.B}:${intentOf(lb)}`);
    for (const [chapter, other, o, l] of [[w.A, w.B, oa, la], [w.B, w.A, ob, lb]] as const) {
      const posts = w.fake.calls.filter((c) => c.method === 'POST' && c.path.includes(`/chapters/${chapter}/`));
      expect(posts.map((c) => c.path.replace(/.*\/chapters\/[^/]+\//, ''))).toEqual(expect.arrayContaining(['collections']));
      expect(w.fake.intentRequest(intentOf(l)).contactId).toBe(Number(o.split(':')[2]));
      const mark = w.fake.calls.length;
      expect(await w.r.getLoad(l.loadId)).toMatchObject({ loadId: l.loadId, status: 'requires_action', amount });
      expect(callsTo(w, chapter, mark).length).toBeGreaterThan(0);
      expect(callsTo(w, other, mark)).toEqual([]);
    }
    expect(w.fake.count('intents')).toBe(2);
  });

  it('R3: a customerId that is not a per-diem owner ref is refused before any request or ledger write', async () => {
    const w = world();
    const mark = w.fake.calls.length;
    const bad = ['0b1d3c9e-6a3f-4c1e-9d41-1f2a3b4c5d6e', 'c:123', `d:${w.A}:7`, `h:${w.A}`, `p:${w.A}:bp1`, `o:${w.A}`, `o:${w.A}:7:8`, 'o::7', `o:${w.A}:../7`, '', 7 as never];
    for (const [i, customerId] of bad.entries()) {
      await expect(start(w.r, customerId, `key-non-owner-${i}`)).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: NOT_OWNER });
    }
    await expect(w.r.createLoad({ customerId: 'x', method: 'card', amount, paymentMethodId: 'pm' }, 'key-card-0001')).rejects.toMatchObject({ code: 'UNSUPPORTED_METHOD', message: 'Crowded loads are hosted only' });
    expect(w.fake.calls.length).toBe(mark);
    expect(w.ledger.keys).toEqual([]);
  });

  it('R4: malformed ids and ids of unseen chapters are UNKNOWN_LOAD with no request, and never grow the cache or the ledger', async () => {
    const w = world();
    const mark = w.fake.calls.length;
    for (const id of [`crowded:${w.A}`, `stripe:${w.A}:x`, `crowded:${w.A}:x:y`, 'crowded:a b:x', '']) {
      await expect(w.r.getLoad(id)).rejects.toMatchObject({ code: 'UNKNOWN_LOAD', message: 'Unknown load' });
      await expect(w.r.refund({ loadId: id, amount }, 'refund-key-0001')).rejects.toMatchObject({ code: 'UNKNOWN_LOAD', message: 'Unknown load' });
    }
    for (let i = 0; i < 100; i++) await expect(w.r.getLoad(`crowded:chapter${i}:int${i}`)).rejects.toMatchObject({ code: 'UNKNOWN_LOAD', message: 'Unknown load' });
    await expect(w.r.refund({ loadId: `crowded:${w.B}:int1`, amount }, 'refund-key-0002')).rejects.toMatchObject({ code: 'UNKNOWN_LOAD' });
    expect(w.fake.calls.length).toBe(mark);
    expect(w.r.chapterCount).toBe(0);
    expect(w.ledger.keys).toEqual([]);
    await start(w.r, await w.owner(w.A), 'key-count-in-a');
    expect(w.r.chapterCount).toBe(1);
    await start(w.r, await w.owner(w.B), 'key-count-in-b');
    expect(w.r.chapterCount).toBe(2);
  });

  it('R5: after a restart a new router over the same ledger and client reads the load, and sees it paid', async () => {
    const w = world();
    const l = await start(w.r, await w.owner(w.A), 'key-before-restart');
    const again = w.router();
    expect(again.chapterCount).toBe(0);
    const read = await again.getLoad(l.loadId);
    expect(read).toEqual(l);
    expect(read).toMatchObject({ status: 'requires_action', amount, action: { type: 'payment_page' } });
    expect(again.chapterCount).toBe(1);
    w.fake.payIntent(`${w.A}:-:${intentOf(l)}`, 'card');
    expect(await w.router().getLoad(l.loadId)).toMatchObject({ status: 'succeeded', amount });
  });

  describe('R6: one key, one chapter, across two routers on one ledger', () => {
    it('refuses the same key for an owner of another chapter, with no request to that chapter', async () => {
      const w = world();
      const [r1, r2] = [w.router(), w.router()];
      const [oa, ob] = [await w.owner(w.A), await w.owner(w.B)];
      await start(r1, oa, 'shared-key-0001');
      const mark = w.fake.calls.length;
      await expect(start(r2, ob, 'shared-key-0001')).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: DIFFERENT });
      expect(callsTo(w, w.B, mark)).toEqual([]);
      expect((await w.ledger.get('hosted:key:shared-key-0001'))?.result).toBe(w.A);
    });

    it('lets exactly one of two concurrent calls through, one intent in total', async () => {
      const w = world();
      const [r1, r2] = [w.router(), w.router()];
      const [oa, ob] = [await w.owner(w.A), await w.owner(w.B)];
      const done = await Promise.allSettled([start(r1, oa, 'racing-key-0001'), start(r2, ob, 'racing-key-0001')]);
      expect(done.filter((d) => d.status === 'fulfilled').map((d) => (d as PromiseFulfilledResult<Load>).value.status)).toEqual(['requires_action']);
      const refused = done.filter((d) => d.status === 'rejected');
      expect(refused.map((d) => (d as PromiseRejectedResult).reason)).toMatchObject([{ code: 'VALIDATION_FAILED', message: DIFFERENT }]);
      expect(w.fake.count('intents')).toBe(1);
    });

    it('refuses the same contact id in another chapter (a hand-made ref) as VALIDATION_FAILED, not UNKNOWN_LOAD', async () => {
      const w = world();
      const [r1, r2] = [w.router(), w.router()];
      const oa = await w.owner(w.A);
      await start(r1, oa, 'same-contact-key-1');
      const mark = w.fake.calls.length;
      await expect(start(r2, `o:${w.B}:${oa.split(':')[2]}`, 'same-contact-key-1')).rejects.toMatchObject({ code: 'VALIDATION_FAILED', message: DIFFERENT });
      expect(callsTo(w, w.B, mark)).toEqual([]);
    });

    it('replays the same key and owner through either router: one collection, one intent', async () => {
      const w = world();
      const [r1, r2] = [w.router(), w.router()];
      const oa = await w.owner(w.A);
      const first = await start(r1, oa, 'replay-key-0001');
      expect(await start(r2, oa, 'replay-key-0001')).toEqual(first);
      expect(await start(r1, oa, 'replay-key-0001')).toEqual(first);
      expect([w.fake.count('collections'), w.fake.count('intents')]).toEqual([1, 1]);
    });

    it('joins two concurrent calls with one key and owner on a fresh router: one intent, one load id', async () => {
      const w = world();
      const oa = await w.owner(w.A);
      const fresh = w.router();
      const [a, b] = await Promise.all([start(fresh, oa, 'double-tap-key-1'), start(fresh, oa, 'double-tap-key-1')]);
      expect(b.loadId).toBe(a.loadId);
      expect([w.fake.count('collections'), w.fake.count('intents')]).toEqual([1, 1]);
      expect(fresh.chapterCount).toBe(1);
    });

    it('R1 (T-1458): two processes, one key, one owner: one wins, the other is retryable, one intent in all, and the retry replays the winner', async () => {
      // The first POST to collections is held until the second router has listed collections or has settled, whichever comes first.
      let armed = false;
      let reached!: () => void;
      const arrived = new Promise<void>((r) => (reached = r));
      let listed!: () => void;
      const saw = new Promise<void>((r) => (listed = r));
      let release!: () => void;
      const gate = new Promise<void>((r) => (release = r));
      let first = true;
      const w = world({
        wrap: (real) => async (input, init) => {
          const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
          const method = init?.method ?? 'GET';
          if (first && method === 'POST' && /\/collections$/.test(url)) {
            first = false;
            armed = true;
            reached();
            await gate;
          } else if (armed && method === 'GET' && /\/collections(\?|$)/.test(url)) listed();
          return real(input, init);
        },
      });
      const [r1, r2] = [w.router(), w.router()];
      const oa = await w.owner(w.A);
      const key = 'two-process-key-1';
      const p1 = attempt(start(r1, oa, key));
      await arrived;
      const p2 = attempt(start(r2, oa, key));
      await Promise.race([p2, saw]);
      release();
      const [x, y] = await Promise.all([p1, p2]);
      const wins = [x, y].filter((v) => !(v instanceof Error)) as Load[];
      const refused = [x, y].filter((v): v is Error => v instanceof Error);
      expect(wins.map((l) => l.status)).toEqual(['requires_action']);
      expect(refused).toMatchObject([{ code: 'PROVIDER_UNAVAILABLE' }]);
      expect([w.fake.count('collections'), w.fake.count('intents')]).toEqual([1, 1]);
      const loser = x instanceof Error ? r1 : r2;
      const mark = w.fake.calls.length;
      const again = await start(loser, oa, key);
      expect(again).toEqual(wins[0]);
      expect(w.fake.calls.slice(mark).filter((c) => c.method === 'POST')).toEqual([]);
    });

    it('refuses a ledger without putIfAbsent at construction', () => {
      const w = world();
      expect(() => w.router({ ledger: { get: (k) => w.ledger.get(k), put: (k, e) => w.ledger.put(k, e) } })).toThrow('CrowdedHostedFunding needs a key ledger with putIfAbsent');
    });
  });

  it('R6b: every key a chapter instance writes is prefixed, so one collection id in two chapters does not collide', async () => {
    let aliased = '';
    let real = '';
    const same = (id: string) => new RegExp(`${id}(?![A-Za-z0-9_-])`, 'g');
    const w = world({
      wrap: (inner, { A, B }) => async (input, init) => {
        const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        const inB = url.includes(`/chapters/${B}/`);
        const res = await inner(inB && real ? url.replace(same(aliased), real) : input, init);
        if (url.includes('/collections') && !url.includes('/intents')) {
          if (res.ok && init?.method === 'POST' && url.includes(`/chapters/${A}/`)) aliased = ((await res.clone().json()) as { data: { id: string } }).data.id;
          if (res.ok && init?.method === 'POST' && inB) real = ((await res.clone().json()) as { data: { id: string } }).data.id;
        }
        if (!inB || !real || !aliased) return res;
        return new Response((await res.text()).replace(same(real), aliased), { status: res.status, headers: res.headers });
      },
    });
    const [oa, ob] = [await w.owner(w.A), await w.owner(w.B)];
    const la = await start(w.r, oa, 'key-prefixed-in-a');
    const lb = await start(w.r, ob, 'key-prefixed-in-b');
    expect(real).not.toBe(aliased);
    expect([la.status, lb.status]).toEqual(['requires_action', 'requires_action']);
    expect(w.fake.count('intents')).toBe(2);
    expect(w.ledger.keys).toEqual(expect.arrayContaining([`chapter:${w.A}:load:claim:${aliased}`, `chapter:${w.B}:load:claim:${aliased}`]));
    for (const k of w.ledger.keys) expect(k.startsWith(`chapter:${w.A}:`) || k.startsWith(`chapter:${w.B}:`) || k.startsWith('hosted:key:')).toBe(true);
    expect(w.ledger.keys.filter((k) => !k.startsWith('chapter:'))).toEqual(['hosted:key:key-prefixed-in-a', 'hosted:key:key-prefixed-in-b']);
  });

  it('R7: it is not an account, sub-account, mirror, credit or member-account port, has no creditWallet, and answers as CrowdedFunding does', async () => {
    const w = world();
    for (const is of [isFundingAccountPort, isMemberSubAccountPort, isMirrorPort, isFundingCreditPort, isMemberAccountPort]) expect(is(w.r)).toBe(false);
    expect('creditWallet' in w.r).toBe(false);
    await expect(w.r.getRefund('r-1')).rejects.toMatchObject({ code: 'UNSUPPORTED_METHOD', message: 'Refunds of Crowded loads are not built yet' });
    await expect(w.r.parseWebhook({}, '{}')).rejects.toMatchObject({ code: 'BAD_SIGNATURE', message: 'Crowded deliveries go to /webhooks/crowded' });
    expect(() => w.router({ hmacKey: 'x'.repeat(31) })).toThrow('CrowdedFunding needs an hmacKey of at least 32 characters');
    expect(() => w.router({ achHoldDays: -1 })).toThrow('CrowdedFunding needs achHoldDays, an integer from 0 to 365');
    for (const redirectHosts of [[], ['https://x']]) expect(() => w.router({ redirectHosts })).toThrow('CrowdedFunding needs redirectHosts: one or more bare lower-case host names');
    expect(() => w.router({ pageTtlMs: 0 })).toThrow('CrowdedFunding pageTtlMs must be a positive integer');
  });

  it('R8: no owner ref, contact id, payer address or url in an error or in the ledger', async () => {
    const w = world();
    const [oa, ob] = [await w.owner(w.A), await w.owner(w.B)];
    const contact = oa.split(':')[2]!;
    const l = await start(w.r, oa, 'key-no-personal-data', { hosted: { ...hosted, successUrl: 'https://app.example/ok?token=abc' } });
    const errors = [
      await attempt(start(w.r, ob, 'key-no-personal-data')),
      await attempt(start(w.r, `c:${contact}`, 'key-no-personal-data-2')),
      await attempt(start(w.r, oa, 'key-no-personal-data-3', { hosted: { ...hosted, successUrl: 'http://evil.example/x' } })),
      await attempt(w.r.getLoad(`crowded:${w.B}:${intentOf(l)}`)),
    ];
    for (const e of errors) {
      expect(e).toBeInstanceOf(Error);
      for (const secret of [oa, ob, `:${contact}`, IP,'://', 'evil', 'token=abc']) expect((e as Error).message).not.toContain(secret);
    }
    const text = JSON.stringify([...w.ledger.store]);
    for (const secret of [IP, '203.0.113', 'token=abc', 'app.example', oa, 'example.test']) expect(text).not.toContain(secret);
  });
});
