// TST-AUTH-002, TST-AUTH-006 (T-1231): the staff console forwards the browser's address on the passkey ceremonies, so the API's per-address
// limit (T-1229) counts console callers. The address is the only x-forwarded-for entry the console sends, and it never leaves the server.
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ forwardedFor: null as string | null, jar: new Map<string, string>(), sets: [] as { name: string; value: string }[], landing: '' }));

vi.mock('next/headers', () => ({
  headers: async () => ({ get: (n: string) => (n === 'x-forwarded-for' ? state.forwardedFor : n === 'x-zuz-console-landing' ? state.landing : n === 'x-zuz-console-access' ? 'access-tok' : null) }),
  cookies: async () => ({
    get: (n: string) => (state.jar.has(n) ? { name: n, value: state.jar.get(n)! } : undefined),
    set: (name: string, value: string) => {
      state.sets.push({ name, value });
      state.jar.set(name, value);
    },
  }),
}));
vi.mock('next/navigation', () => ({ redirect: () => undefined }));

import { consoleApi } from './api.ts';
import { encodeLanding } from './session.ts';
import { beginSignIn, finishSignIn } from '../app/sign-in/actions.ts';
import { beginStepUp, finishStepUp } from '../app/step-up.ts';

interface Seen { url: string; headers: Record<string, string> }
const seen: Seen[] = [];
const fakeFetch = (async (url: unknown, init?: RequestInit) => {
  seen.push({ url: String(url), headers: { ...(init?.headers as Record<string, string>) } });
  const body = String(url).endsWith('/auth/step-up')
    ? { options: { challenge: 'c' }, stepUpToken: 'su', expiresAt: '2099-01-01T00:00:00Z' }
    : { options: { challenge: 'c' }, tokens: { accessToken: 'a', refreshToken: 'r', expiresAt: '2099-01-01T00:00:00Z', refreshExpiresAt: '2099-02-01T00:00:00Z' } };
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
}) as typeof fetch;
const xff = (s: Seen): string | undefined => Object.entries(s.headers).find(([k]) => k.toLowerCase() === 'x-forwarded-for')?.[1];

beforeEach(() => {
  seen.length = 0;
  state.forwardedFor = null;
  state.jar = new Map([['zuz_console_device', 'console-device-1']]);
  state.sets = [];
  state.landing = encodeLanding({ kind: 'dashboard', institution: { id: 'i1', name: 'Yeshiva', market: 'IL' }, role: 'admin', paymentReference: 'ZUZ-7M4QX2HD' });
  process.env['CONSOLE_ENVIRONMENT'] = 'local';
  process.env['CONSOLE_API_URL'] = 'http://api.example/v1';
  vi.stubGlobal('fetch', fakeFetch);
});

describe('the console forwards the browser address on the passkey ceremonies (T-1231)', () => {
  it('(a) authenticate sends the address as the only x-forwarded-for entry on the options and verify calls, and nothing without one', async () => {
    const api = consoleApi('http://api.example/v1', fakeFetch);
    await api.authenticate('d1', undefined, { clientIp: '198.51.100.7' });
    await api.authenticate('d1', { id: 'cred' }, { clientIp: '198.51.100.7' });
    expect(seen.map(xff)).toEqual(['198.51.100.7', '198.51.100.7']);
    await api.authenticate('d1');
    await api.authenticate('d1', { id: 'cred' }, {});
    expect(xff(seen[2]!)).toBeUndefined();
    expect(xff(seen[3]!)).toBeUndefined();
  });

  it('(b) beginSignIn and finishSignIn pass the last x-forwarded-for entry; a missing or malformed header forwards nothing', async () => {
    state.forwardedFor = '203.0.113.9, 198.51.100.7';
    await beginSignIn();
    await finishSignIn({ id: 'cred' });
    expect(seen).toHaveLength(2);
    expect(seen.map(xff)).toEqual(['198.51.100.7', '198.51.100.7']);
    for (const bad of [null, '', 'not an address', '198.51.100.7, <script>']) {
      seen.length = 0;
      state.forwardedFor = bad;
      await beginSignIn();
      await finishSignIn({ id: 'cred' });
      expect(seen).toHaveLength(2);
      expect(seen.map(xff)).toEqual([undefined, undefined]);
    }
  });

  it('(c) beginStepUp and finishStepUp forward the same address on POST /auth/step-up', async () => {
    state.forwardedFor = '203.0.113.9, 198.51.100.7';
    await beginStepUp();
    await finishStepUp({ id: 'cred' });
    expect(seen.map((s) => s.url.endsWith('/auth/step-up'))).toEqual([true, true]);
    expect(seen.map(xff)).toEqual(['198.51.100.7', '198.51.100.7']);
  });

  it('(d) the address appears in no server-action return value, log line or cookie', async () => {
    const logs: string[] = [];
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logs.push(a.map(String).join(' '))));
    state.forwardedFor = '203.0.113.9, 198.51.100.7';
    const returned = [await beginSignIn(), await finishSignIn({ id: 'cred' }), await beginStepUp(), await finishStepUp({ id: 'cred' })];
    spies.forEach((s) => s.mockRestore());
    expect(JSON.stringify(returned)).not.toContain('198.51.100.7');
    expect(logs.join('\n')).not.toContain('198.51.100.7');
    expect(JSON.stringify(state.sets)).not.toContain('198.51.100.7');
  });
});
