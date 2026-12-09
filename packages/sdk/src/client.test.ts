import { describe, expect, it } from 'vitest';
import { fromWire, toWire, money } from '@zuz/domain';
import { ApiError, createClient, operationHeaders } from './client.ts';
import fs from 'node:fs';

interface Call {
  url: string;
  init: RequestInit;
}

function fakeFetch(handler: (c: Call) => { status: number; body?: unknown; problem?: boolean }) {
  const calls: Call[] = [];
  const f = (async (input: URL | RequestInfo, init?: RequestInit) => {
    const c = { url: String(input), init: init ?? {} };
    calls.push(c);
    const r = handler(c);
    const text = r.body === undefined ? '' : JSON.stringify(r.body);
    return new Response(r.status === 204 ? null : text, { status: r.status, headers: { 'content-type': r.problem ? 'application/problem+json' : 'application/json' } });
  }) as typeof fetch;
  return { fetch: f, calls };
}

const headersOf = (c: Call) => Object.fromEntries(Object.entries((c.init.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));

interface ParsedOp {
  idempotency: boolean;
  stepUp: boolean | 'when-asked';
  line: number;
}

/** Reads the header declarations of every operation under `paths:` (stops at the top-level `components:`). */
function parseContract(): { ops: Map<string, ParsedOp>; componentsLine: number } {
  const yaml = fs.readFileSync(new URL('../../../contracts/openapi.yaml', import.meta.url), 'utf8');
  const ops = new Map<string, ParsedOp>();
  let path = '';
  let cur: ParsedOp | undefined;
  let componentsLine = -1;
  const lines = yaml.split('\n');
  for (const [i, line] of lines.entries()) {
    if (/^components:/.test(line)) {
      componentsLine = i;
      break;
    }
    const p = /^ {2}(\/[^:]+):\s*$/.exec(line);
    if (p) path = p[1]!;
    const m = /^ {4}(get|post|patch|delete):\s*$/.exec(line);
    if (m) {
      cur = { idempotency: false, stepUp: false, line: i };
      ops.set(`${m[1]!} ${path}`, cur);
    }
    if (!cur) continue;
    if (line.includes('#/components/parameters/IdempotencyKey')) cur.idempotency = true;
    if (line.includes('#/components/parameters/StepUp')) cur.stepUp = true;
    else if (/\{ name: X-Step-Up, in: header/.test(line)) cur.stepUp = 'when-asked';
  }
  return { ops, componentsLine };
}

describe('step-up when asked (TST-AUTH-006)', () => {
  const ID = '11111111-1111-4111-8111-111111111111';
  const setup = (opts: { withToken?: boolean; token?: () => Promise<string> | string } = {}) => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: {} }));
    let asked = 0;
    const getStepUpToken = opts.token ?? (() => 'su-secret-1');
    const api = createClient({
      baseUrl: 'https://api.zuz.example/v1',
      fetch,
      getAccessToken: () => 'tok',
      newIdempotencyKey: () => 'generated-key',
      ...(opts.withToken === false ? {} : { getStepUpToken: () => { asked++; return getStepUpToken(); } }),
    });
    return { api, calls, asked: () => asked };
  };

  it('per-diem status with stepUp: true asks once and sends x-step-up and an idempotency key', async () => {
    const { api, calls, asked } = setup();
    await api.post('/per-diem/{id}/card/status', { path: { id: ID }, body: { status: 'active' }, stepUp: true });
    expect(asked()).toBe(1);
    const h = headersOf(calls[0]!);
    expect(h['x-step-up']).toBe('su-secret-1');
    expect(h['idempotency-key']).toBe('generated-key');
  });

  it('per-diem status without stepUp asks nothing and sends no x-step-up', async () => {
    const { api, calls, asked } = setup();
    await api.post('/per-diem/{id}/card/status', { path: { id: ID }, body: { status: 'frozen' } });
    expect(asked()).toBe(0);
    const h = headersOf(calls[0]!);
    expect(h['x-step-up']).toBeUndefined();
    expect(h['idempotency-key']).toBe('generated-key');
  });

  it('card status behaves the same way', async () => {
    const { api, calls, asked } = setup();
    await api.post('/cards/{id}/status', { path: { id: ID }, body: { status: 'active' }, stepUp: true });
    await api.post('/cards/{id}/status', { path: { id: ID }, body: { status: 'frozen' } });
    expect(asked()).toBe(1);
    expect(headersOf(calls[0]!)['x-step-up']).toBe('su-secret-1');
    expect(headersOf(calls[0]!)['idempotency-key']).toBe('generated-key');
    expect(headersOf(calls[1]!)['x-step-up']).toBeUndefined();
    expect(headersOf(calls[1]!)['idempotency-key']).toBe('generated-key');
  });

  it('stepUp: true on an operation that always steps up asks once, not twice', async () => {
    const { api, calls, asked } = setup();
    await api.post('/me/closure', { stepUp: true } as never);
    expect(asked()).toBe(1);
    expect(headersOf(calls[0]!)['x-step-up']).toBe('su-secret-1');
  });

  it('stepUp: true where the contract has no header rejects before any fetch, naming the operation and not the token', async () => {
    const { api, calls, asked } = setup();
    const err = await api.get('/per-diem', { stepUp: true }).catch((e: unknown) => e as Error);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).toContain('get /per-diem');
    expect((err as Error).message).not.toContain('su-secret-1');
    expect(calls).toHaveLength(0);
    expect(asked()).toBe(0);
  });

  it('stepUp: true with no getStepUpToken on a when-asked operation rejects before any fetch', async () => {
    const { api, calls } = setup({ withToken: false });
    await expect(api.post('/cards/{id}/status', { path: { id: ID }, body: { status: 'active' }, stepUp: true })).rejects.toThrow(/step-up/);
    expect(calls).toHaveLength(0);
  });

  it('a refused passkey (getStepUpToken rejects) sends nothing', async () => {
    const { api, calls } = setup({ token: () => Promise.reject(new Error('passkey refused')) });
    await expect(api.post('/per-diem/{id}/card/status', { path: { id: ID }, body: { status: 'active' }, stepUp: true })).rejects.toThrow('passkey refused');
    expect(calls).toHaveLength(0);
  });
});

describe('sdk client', () => {
  it('sends the bearer token, JSON body, path and query params', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 200, body: { items: [], nextCursor: undefined } }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1/', fetch, getAccessToken: () => 'tok' });
    const page = await api.get('/accounts/{id}/transactions', { path: { id: '11111111-1111-4111-8111-111111111111' }, query: { limit: 10 } });
    expect(page.items).toEqual([]);
    expect(calls[0]!.url).toBe('https://api.zuz.example/v1/accounts/11111111-1111-4111-8111-111111111111/transactions?limit=10');
    expect(headersOf(calls[0]!)['authorization']).toBe('Bearer tok');
  });

  it('adds Idempotency-Key and X-Step-Up exactly where the contract declares them', async () => {
    const { fetch, calls } = fakeFetch(() => ({ status: 201, body: { id: 'x', state: 'created', amount: toWire(money(5000n, 'ILS')) } }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su', newIdempotencyKey: () => 'generated-key' });
    const t = await api.post('/transfers', { body: { toPartyId: '11111111-1111-4111-8111-111111111111', amount: toWire(money(5000n, 'ILS')) } });
    expect(fromWire(t.amount)).toEqual(money(5000n, 'ILS'));
    const h = headersOf(calls[0]!);
    expect(h['idempotency-key']).toBe('generated-key');
    expect(h['x-step-up']).toBe('su');
    expect(h['content-type']).toBe('application/json');
    await api.get('/me/capabilities');
    const h2 = headersOf(calls[1]!);
    expect(h2['idempotency-key']).toBeUndefined();
    expect(h2['x-step-up']).toBeUndefined();
  });

  it('reuses the caller-supplied idempotency key on retry (REQ-PAY-005)', async () => {
    let n = 0;
    const { fetch, calls } = fakeFetch(() => (++n === 1 ? { status: 503, problem: true, body: { type: 'x', title: 'x', status: 503, code: 'PROVIDER_UNAVAILABLE' } } : { status: 201, body: { id: 'x', state: 'created', amount: toWire(money(1n, 'USD')) } }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su' });
    const body = { toPartyId: '11111111-1111-4111-8111-111111111111', amount: toWire(money(1n, 'USD')) };
    await expect(api.post('/transfers', { body, idempotencyKey: 'client-key-1' })).rejects.toBeInstanceOf(ApiError);
    await api.post('/transfers', { body, idempotencyKey: 'client-key-1' });
    expect(calls.map((c) => headersOf(c)['idempotency-key'])).toEqual(['client-key-1', 'client-key-1']);
  });

  it('maps problem+json to ApiError with the closed code set', async () => {
    const { fetch } = fakeFetch(() => ({ status: 422, problem: true, body: { type: 'https://api.zuz.example/errors/limit-exceeded', title: 'Limit exceeded', status: 422, code: 'LIMIT_EXCEEDED', detail: 'Remaining ₪1,000', traceId: 't-1' } }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok', getStepUpToken: () => 'su' });
    try {
      await api.post('/transfers', { body: { toPartyId: '11111111-1111-4111-8111-111111111111', amount: toWire(money(120_000n, 'ILS')) } });
      throw new Error('unreachable');
    } catch (e) {
      const err = e as ApiError;
      expect(err).toBeInstanceOf(ApiError);
      expect(err.code).toBe('LIMIT_EXCEEDED');
      expect(err.status).toBe(422);
      expect(err.problem.traceId).toBe('t-1');
      expect(err.message).toBe('Remaining ₪1,000');
    }
  });

  it('turns a non-problem failure (gateway HTML) into a typed error too', async () => {
    const f = (async () => new Response('<html>bad gateway</html>', { status: 503 })) as typeof fetch;
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch: f });
    await expect(api.get('/me/capabilities')).rejects.toMatchObject({ code: 'PROVIDER_UNAVAILABLE', status: 503 });
  });

  it('refuses to call a money operation without a step-up provider', async () => {
    const { fetch } = fakeFetch(() => ({ status: 201 }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok' });
    await expect(api.post('/loads', { body: { memberPartyId: '11111111-1111-4111-8111-111111111111', amount: toWire(money(1n, 'USD')), method: 'card' } })).rejects.toThrow(/step-up/);
  });

  it('204 responses resolve to undefined', async () => {
    const { fetch } = fakeFetch(() => ({ status: 204 }));
    const api = createClient({ baseUrl: 'https://api.zuz.example/v1', fetch, getAccessToken: () => 'tok' });
    await expect(api.delete('/agent-grants/{id}', { path: { id: '11111111-1111-4111-8111-111111111111' } })).resolves.toBeUndefined();
  });

  it('the header table matches the contract: every op with Idempotency-Key / X-Step-Up is listed, and nothing else', () => {
    const { ops } = parseContract();
    const expected = Object.fromEntries([...ops].filter(([, v]) => v.idempotency || v.stepUp).map(([k, v]) => [k, { idempotency: v.idempotency, stepUp: v.stepUp }]));
    expect(operationHeaders).toEqual(expected);
  });

  it('exactly two operations take the step-up when asked', () => {
    const { ops, componentsLine } = parseContract();
    const ask = ['post /cards/{id}/status', 'post /per-diem/{id}/card/status'];
    expect([...ops].filter(([, v]) => v.stepUp === 'when-asked').map(([k]) => k).sort()).toEqual(ask);
    expect(Object.entries(operationHeaders).filter(([, v]) => v.stepUp === 'when-asked').map(([k]) => k).sort()).toEqual(ask);
    // the shared StepUp component (name: X-Step-Up under components:) marks nothing
    expect(ops.get('post /admin/alerts/{id}/decisions')?.stepUp).toBe(false);
    expect(operationHeaders['post /admin/alerts/{id}/decisions']?.stepUp).not.toBe('when-asked');
    // a parsed operation never comes from a line after `components:`
    expect(componentsLine).toBeGreaterThan(0);
    for (const [, v] of ops) expect(v.line).toBeLessThan(componentsLine);
  });

  it('regenerated types are in sync with the contract (run `pnpm --filter @zuz/sdk generate`)', () => {
    const generated = fs.readFileSync(new URL('./schema.generated.ts', import.meta.url), 'utf8');
    const yaml = fs.readFileSync(new URL('../../../contracts/openapi.yaml', import.meta.url), 'utf8');
    for (const op of yaml.matchAll(/operationId: (\w+)/g)) expect(generated, `missing ${op[1]}`).toContain(`${op[1]}:`);
  });
});
