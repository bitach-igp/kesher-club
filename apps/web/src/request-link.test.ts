// The browser script of the request-link page (T-1109), run against a stub page: it reads the token from the URL fragment, asks the
// public preview, and writes the answer as text. It must never put the answer in markup, send credentials or a referrer, or call
// anything but the preview; a dead link says so, and a busy or offline preview leaves the generic text.
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';

const script = readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public/request-link.js'), 'utf8');
const TOKEN = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQ'; // 43 characters

interface Node {
  attrs: Record<string, string>;
  hidden: boolean;
  textContent: string;
  innerHTML?: never;
}
const node = (attrs: Record<string, string> = {}): Node => ({ attrs, hidden: attrs['data-rl'] !== 'generic' && 'data-rl' in attrs, textContent: '' });

/** One page with the generic, preview and gone blocks of one language. */
function page(hash: string, answer: (url: string, init: Record<string, unknown>) => Promise<{ status: number; ok: boolean; json: () => Promise<unknown> }>) {
  const blocks = { generic: node({ 'data-rl': 'generic' }), preview: node({ 'data-rl': 'preview' }), gone: node({ 'data-rl': 'gone' }) };
  const name = node({ 'data-rl-name': '', 'data-fallback': 'Someone' });
  name.textContent = 'Someone';
  const amount = node({ 'data-rl-amount': '' });
  const calls: { url: string; init: Record<string, unknown> }[] = [];
  const root = {
    getAttribute: (k: string) => (k === 'data-api' ? 'https://api.example.test/v1' : null),
    querySelectorAll: (sel: string) => (sel === '[data-rl]' ? Object.values(blocks).map((b) => ({ ...b, getAttribute: (k: string) => b.attrs[k] ?? null, set hidden(v: boolean) { b.hidden = v; }, get hidden() { return b.hidden; } })) : sel === '[data-rl-name]' ? [Object.assign(name, { getAttribute: (k: string) => name.attrs[k] ?? null })] : [amount]),
  };
  const sandbox = {
    window: { location: { hash } },
    document: { getElementById: (id: string) => (id === 'request-link' ? root : null) },
    fetch: (url: string, init: Record<string, unknown>) => (calls.push({ url, init }), answer(url, init)),
  };
  runInNewContext(script, sandbox);
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const shown = () => (Object.entries(blocks).find(([, b]) => !b.hidden) ?? ['none'])[0];
  return { blocks, name, amount, calls, settle, shown };
}
const json = (status: number, body: unknown = {}) => async () => ({ status, ok: status < 300, json: async () => body });

describe('request-link.js', () => {
  it('shows the requester and the amount as text, from the fragment token, with no credentials and no referrer', async () => {
    const p = page(`#${TOKEN}`, json(200, { requesterDisplayName: 'Dana E.', amount: { minor: '1234567', currency: 'ILS' }, expiresAt: '2026-12-01T00:00:00Z' }));
    await p.settle();
    expect(p.calls).toHaveLength(1);
    expect(p.calls[0]!.url).toBe(`https://api.example.test/v1/p2p/request-links/${TOKEN}/preview`);
    expect(p.calls[0]!.init).toMatchObject({ method: 'GET', credentials: 'omit', referrerPolicy: 'no-referrer' });
    expect(Object.keys((p.calls[0]!.init as { headers: object }).headers)).toEqual(['accept']); // only a CORS-safelisted header: a simple request, no preflight
    expect(p.shown()).toBe('preview');
    expect(p.name.textContent).toBe('Dana E.');
    expect(p.amount.textContent).toBe('₪12,345.67');
  });

  it('writes a hostile name as text, and falls back to the generic word when there is no name', async () => {
    const hostile = page(`#${TOKEN}`, json(200, { requesterDisplayName: '<img src=x onerror=alert(1)>', amount: { minor: '5', currency: 'USD' } }));
    await hostile.settle();
    expect(hostile.name.textContent).toBe('<img src=x onerror=alert(1)>'); // textContent never parses markup
    expect(hostile.amount.textContent).toBe('$0.05');
    const bare = page(`#${TOKEN}`, json(200, { amount: { minor: '100', currency: 'USD' } }));
    await bare.settle();
    expect(bare.name.textContent).toBe('Someone');
  });

  it('says "no longer valid" for a 404 and for a missing or malformed fragment, without calling the API for the latter', async () => {
    const dead = page(`#${TOKEN}`, json(404));
    await dead.settle();
    expect(dead.shown()).toBe('gone');
    for (const hash of ['', '#', '#short', `#${TOKEN}x`, `#${TOKEN.slice(1)}!`, `?t=${TOKEN}`]) {
      const p = page(hash, json(200));
      await p.settle();
      expect(p.calls, hash).toHaveLength(0);
      expect(p.shown(), hash).toBe('gone');
    }
  });

  it('leaves the generic text when the preview is busy, broken or unreachable, and for an answer it cannot read', async () => {
    for (const answer of [json(429), json(500), json(200, { amount: { minor: 'x', currency: 'ILS' } }), json(200, {}), () => Promise.reject(new Error('offline'))]) {
      const p = page(`#${TOKEN}`, answer);
      await p.settle();
      expect(p.shown()).toBe('generic');
    }
  });

  it('never stores anything: no cookie, local storage or history call is in the script', () => {
    for (const word of ['cookie', 'localStorage', 'sessionStorage', 'indexedDB', 'innerHTML', 'document.write', 'eval(', 'XMLHttpRequest', 'sendBeacon', 'history.']) expect(script).not.toContain(word);
  });
});
