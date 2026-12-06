// T-1182: the GitHub App manifest-flow helper (tools/github-app.mjs). No network: fetch is stubbed.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildManifest, checkKeyPath, convert, fingerprint, formPage, makeHandler, PERMISSIONS, REPO_ROOT, summary, writeKey } from './github-app.mjs';

test('manifest asks only for the autopilot permissions, no webhook and no events', () => {
  const m = buildManifest({ name: 'zuz-autopilot', org: 'bitach-igp', port: 3917 });
  assert.deepEqual(m.default_permissions, {
    contents: 'write', pull_requests: 'write', statuses: 'write', issues: 'write', checks: 'read', metadata: 'read',
  });
  assert.equal(m.public, false);
  assert.equal(m.hook_attributes.active, false);
  assert.deepEqual(m.default_events, []);
  assert.equal(m.redirect_url, 'http://127.0.0.1:3917/callback');
  assert.ok(Object.isFrozen(PERMISSIONS));
  assert.throws(() => buildManifest({ name: 'Bad Name', org: 'x', port: 1 }), /invalid app name/);
});

test('the key path must be outside the repository and must not exist yet', () => {
  assert.throws(() => checkKeyPath(undefined), /required/);
  assert.throws(() => checkKeyPath(join(REPO_ROOT, 'key.pem')), /outside the repository/);
  assert.throws(() => checkKeyPath(join(REPO_ROOT, 'tools', 'x', 'key.pem')), /outside the repository/);
  assert.throws(() => checkKeyPath(REPO_ROOT), /outside the repository/);
  const dir = mkdtempSync(join(tmpdir(), 'ghapp-'));
  assert.equal(checkKeyPath(join(dir, 'new.pem')), join(dir, 'new.pem'));
  writeFileSync(join(dir, 'old.pem'), 'x');
  assert.throws(() => checkKeyPath(join(dir, 'old.pem')), /refusing to overwrite/);
});

test('the form page posts the manifest to the org new-app screen with the state, escaped', () => {
  const manifest = buildManifest({ name: 'zuz-autopilot', org: 'bitach-igp', port: 3917 });
  const html = formPage({ org: 'bitach-igp', manifest, state: 'abc123' });
  assert.match(html, /action="https:\/\/github\.com\/organizations\/bitach-igp\/settings\/apps\/new\?state=abc123"/);
  assert.match(html, /name="manifest" value="\{&#34;name&#34;:&#34;zuz-autopilot&#34;/);
  assert.doesNotMatch(html, /value="\{"/);
  const hostile = formPage({ org: '"><script>alert(1)</script>', manifest: { ...manifest, name: '<img src=x>' }, state: 's' });
  assert.doesNotMatch(hostile, /<script>alert|<img src/);
});

test('convert exchanges the code once and rejects bad codes and bad answers', async () => {
  const calls = [];
  const ok = async (url, init) => {
    calls.push([url, init.method]);
    return { status: 201, json: async () => ({ id: 42, slug: 'zuz-autopilot', pem: 'PEM', owner: { login: 'bitach-igp' } }) };
  };
  const app = await convert('code_1-x', ok);
  assert.equal(app.id, 42);
  assert.deepEqual(calls, [['https://api.github.com/app-manifests/code_1-x/conversions', 'POST']]);
  await assert.rejects(convert('../etc', ok), /invalid code/);
  await assert.rejects(convert('c', async () => ({ status: 404, json: async () => ({}) })), /HTTP 404/);
  await assert.rejects(convert('c', async () => ({ status: 201, json: async () => ({ id: 1 }) })), /missing/);
});

test('the summary never carries the private key', () => {
  const s = summary({ id: 42, slug: 'zuz-autopilot', pem: '-----BEGIN RSA PRIVATE KEY-----secret', owner: { login: 'bitach-igp' } }, '/home/zvi/.zuz/a.pem');
  assert.equal(s.key_file, 'a.pem');
  assert.equal(s.key_path, undefined);
  assert.equal(s.bot_login, 'zuz-autopilot[bot]');
  assert.equal(s.install_url, 'https://github.com/apps/zuz-autopilot/installations/new');
  assert.equal(s.key_fingerprint, fingerprint('-----BEGIN RSA PRIVATE KEY-----secret'));
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE KEY|secret/);
});

test('the key is written once, 0600 where the OS supports it, and never over an existing file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ghapp-'));
  const p = join(dir, 'k.pem');
  writeKey(p, 'PEM');
  assert.equal(readFileSync(p, 'utf8'), 'PEM');
  if (process.platform !== 'win32') assert.equal(statSync(p).mode & 0o777, 0o600);
  assert.throws(() => writeKey(p, 'OTHER'), /EEXIST/);
  assert.equal(readFileSync(p, 'utf8'), 'PEM');
});

function fakeRes() {
  const r = { status: 0, body: '', writeHead(code) { r.status = code; return r; }, end(b = '') { r.body += b; return r; } };
  return r;
}

function harness(overrides = {}) {
  const calls = { convert: 0, write: 0, done: [], error: [] };
  const handler = makeHandler({
    org: 'bitach-igp',
    manifest: buildManifest({ name: 'zuz-autopilot', org: 'bitach-igp', port: 3917 }),
    state: 'goodstate',
    port: 3917,
    keyPath: '/keys/k.pem',
    convertImpl: async () => { calls.convert += 1; return { id: 7, slug: 'zuz-autopilot', pem: '-----BEGIN PRIVATE KEY-----TOPSECRET' }; },
    writeKeyImpl: () => { calls.write += 1; },
    onDone: (v) => calls.done.push(v),
    onError: (e) => calls.error.push(e),
    ...overrides,
  });
  return { handler, calls };
}

const req = (url, host = '127.0.0.1:3917') => ({ url, headers: { host } });

test('the server refuses other Host headers (DNS rebinding) and unknown paths', async () => {
  const { handler, calls } = harness();
  const r1 = fakeRes();
  await handler(req('/', 'evil.example:3917'), r1);
  assert.equal(r1.status, 421);
  const r2 = fakeRes();
  await handler(req('/other'), r2);
  assert.equal(r2.status, 404);
  const r3 = fakeRes();
  await handler(req('/'), r3);
  assert.equal(r3.status, 200);
  assert.match(r3.body, /state=goodstate/);
  assert.equal(calls.convert, 0);
});

test('a callback with the wrong state is refused before the code is exchanged', async () => {
  const { handler, calls } = harness();
  const r = fakeRes();
  await handler(req('/callback?code=abc&state=forged'), r);
  assert.equal(r.status, 400);
  assert.equal(calls.convert, 0);
  assert.equal(calls.write, 0);
  assert.match(calls.error[0].message, /state mismatch/);
});

test('a good callback writes the key once and reports a summary without it', async () => {
  const { handler, calls } = harness();
  const r = fakeRes();
  await handler(req('/callback?code=abc&state=goodstate'), r);
  assert.equal(r.status, 200);
  assert.equal(calls.convert, 1);
  assert.equal(calls.write, 1);
  assert.doesNotMatch(r.body, /TOPSECRET|PRIVATE KEY/);
  assert.doesNotMatch(JSON.stringify(calls.done[0], null, 2), /TOPSECRET|PRIVATE KEY/);
  assert.equal(calls.done[0].bot_login, 'zuz-autopilot[bot]');
});
