// The native session store (T-1250, TST-AUTH-002, TST-AUTH-007): tokens and the install id in the platform secure store, behind the
// existing Session and InstallIdStore seams. The native module is a fake with expo-secure-store's synchronous getItem / setItem and
// async deleteItemAsync, recording the options of every call; no native code loads here.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { uuidv7 } from '@zuz/domain';
import { installId, type TokenPair } from './session.ts';
import { secureInstallIdStore, secureSession, SESSION_KEY, type SecureKeyStore } from './secure-session.ts';

const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 6;
const KEY_SHAPE = /^zuz\.[a-zA-Z.]+$/;
const INSTALL_KEY = 'zuz.installId';

interface Call {
  op: 'get' | 'set' | 'delete';
  key: string;
  options: { keychainAccessible?: number } | undefined;
}

/** A fake secure store: `failOn` makes that operation throw an error that embeds the value it was given. */
function fakeStore(initial: Record<string, string> = {}, failOn: ReadonlySet<Call['op']> = new Set()) {
  const items = new Map(Object.entries(initial));
  const calls: Call[] = [];
  const store: SecureKeyStore = {
    WHEN_UNLOCKED_THIS_DEVICE_ONLY,
    getItem(key, options) {
      calls.push({ op: 'get', key, options });
      if (failOn.has('get')) throw new Error(`read failed for ${key}`);
      return items.get(key) ?? null;
    },
    setItem(key, value, options) {
      calls.push({ op: 'set', key, options });
      if (failOn.has('set')) throw new Error(`write failed: ${value}`);
      items.set(key, value);
    },
    async deleteItemAsync(key, options) {
      calls.push({ op: 'delete', key, options });
      if (failOn.has('delete')) throw new Error(`delete failed for ${key}`);
      items.delete(key);
    },
  };
  return { store, items, calls };
}

const pair: TokenPair = { accessToken: 'ACCESS-SECRET-1', refreshToken: 'REFRESH-SECRET-1', accessExpiresAt: '2026-12-08T10:00:00.000Z' };
const flush = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => vi.restoreAllMocks());

describe('secureInstallIdStore is an InstallIdStore (a)', () => {
  it('makes and keeps an id on the first launch and returns the kept one on the second', () => {
    const { store, items } = fakeStore();
    const first = installId(secureInstallIdStore(store), () => uuidv7());
    expect(items.get(INSTALL_KEY)).toBe(first);
    expect(installId(secureInstallIdStore(store), () => 'a-different-id')).toBe(first);
  });

  it('still returns an id for this launch when the store throws on read or on write', () => {
    expect(installId(secureInstallIdStore(fakeStore({}, new Set(['get'])).store), () => 'launch-id')).toBe('launch-id');
    expect(installId(secureInstallIdStore(fakeStore({}, new Set(['set'])).store), () => 'launch-id')).toBe('launch-id');
    expect(installId(secureInstallIdStore(fakeStore({}, new Set(['get', 'set'])).store), () => 'launch-id')).toBe('launch-id');
  });
});

describe('secureSession is a Session (b)', () => {
  it('signIn keeps the pair in memory and writes it under one key as JSON', () => {
    const { store, items } = fakeStore();
    const s = secureSession(store, 'dev-1');
    s.signIn({ ...pair, restrictedUntil: '2026-12-09T10:00:00.000Z' });
    expect(s.accessToken()).toBe('ACCESS-SECRET-1');
    expect(s.restrictedUntil()).toBe('2026-12-09T10:00:00.000Z');
    expect(s.deviceId()).toBe('dev-1');
    expect([...items.keys()]).toEqual([SESSION_KEY]);
    expect(JSON.parse(items.get(SESSION_KEY)!)).toEqual({ ...pair, restrictedUntil: '2026-12-09T10:00:00.000Z' });
  });

  it('signOut clears memory at once and deletes the key; the install id survives it', async () => {
    const { store, items } = fakeStore();
    const id = installId(secureInstallIdStore(store), () => 'kept-install-id');
    const s = secureSession(store, id);
    s.signIn(pair);
    s.setOtpSession('otp-token-1');
    s.signOut();
    expect(s.accessToken()).toBeUndefined();
    expect(s.otpSession()).toBeUndefined();
    await flush();
    expect(items.has(SESSION_KEY)).toBe(false);
    expect(items.get(INSTALL_KEY)).toBe('kept-install-id');
    expect(s.deviceId()).toBe('kept-install-id');
  });

  it('setOtpSession is memory only and never written', () => {
    const { store, items, calls } = fakeStore();
    const s = secureSession(store, 'dev-1');
    s.setOtpSession('otp-token-1');
    expect(s.otpSession()).toBe('otp-token-1');
    expect(items.size).toBe(0);
    expect(calls.filter((c) => c.op !== 'get')).toEqual([]);
    s.signIn(pair);
    expect(s.otpSession()).toBeUndefined();
    expect(items.get(SESSION_KEY)).not.toContain('otp-token-1');
  });
});

describe('what is written, and what is never said (c)', () => {
  it('every write is this-device-only and every key is one the secure store allows', async () => {
    const { store, calls } = fakeStore();
    installId(secureInstallIdStore(store), () => 'id-1');
    const s = secureSession(store, 'id-1');
    s.signIn(pair);
    s.signOut();
    await flush();
    const writes = calls.filter((c) => c.op === 'set');
    expect(writes.map((c) => c.key).sort()).toEqual([INSTALL_KEY, SESSION_KEY].sort());
    for (const w of writes) expect(w.options, w.key).toEqual({ keychainAccessible: WHEN_UNLOCKED_THIS_DEVICE_ONLY });
    for (const c of calls) expect(c.key, c.key).toMatch(KEY_SHAPE);
    expect(SESSION_KEY).toMatch(KEY_SHAPE);
  });

  it('a failing store never puts a token in the console, an error message or a thrown error', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    const seen: Error[] = [];
    const { store } = fakeStore({}, new Set(['set', 'delete']));
    const s = secureSession(store, 'dev-1', (e) => seen.push(e));
    expect(() => s.signIn(pair)).not.toThrow();
    expect(s.accessToken()).toBe('ACCESS-SECRET-1'); // this launch still has the member signed in
    expect(() => s.signOut()).not.toThrow();
    await flush();
    expect(s.accessToken()).toBeUndefined();
    expect(seen.length).toBeGreaterThan(0);
    for (const e of seen) {
      expect(e.message).not.toMatch(/SECRET/);
      expect(e.cause).toBeUndefined();
      expect(JSON.stringify(e)).not.toMatch(/SECRET/);
    }
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
  });

  it('a store that throws on read starts the session signed out without a throw or a log', () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { store } = fakeStore({ [SESSION_KEY]: JSON.stringify(pair) }, new Set(['get']));
    const s = secureSession(store, 'dev-1');
    expect(s.accessToken()).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();
  });
});

describe('a stored pair that cannot be used is deleted at start (d)', () => {
  it.each([
    ['not JSON', 'REFRESH-SECRET-not-json{'],
    ['JSON that is not an object', '"just a string"'],
    ['null', 'null'],
    ['no refreshToken', JSON.stringify({ accessToken: 'a', accessExpiresAt: '2026-12-08T10:00:00.000Z' })],
    ['an empty refreshToken', JSON.stringify({ ...pair, refreshToken: '' })],
    ['a refreshToken that is not text', JSON.stringify({ ...pair, refreshToken: 7 })],
  ])('%s: the key goes and the session starts signed out', async (_name, stored) => {
    const { store, items } = fakeStore({ [SESSION_KEY]: stored, [INSTALL_KEY]: 'kept' });
    const s = secureSession(store, 'dev-1');
    expect(s.accessToken()).toBeUndefined();
    await flush();
    expect(items.has(SESSION_KEY)).toBe(false);
    expect(items.get(INSTALL_KEY)).toBe('kept');
  });

  it('a valid stored pair is left in place and does not sign anyone in (restoring it is T-1251)', async () => {
    const { store, items } = fakeStore({ [SESSION_KEY]: JSON.stringify(pair) });
    const s = secureSession(store, 'dev-1');
    expect(s.accessToken()).toBeUndefined();
    await flush();
    expect(items.get(SESSION_KEY)).toBe(JSON.stringify(pair));
  });
});
