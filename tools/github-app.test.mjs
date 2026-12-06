// T-1182: the GitHub App manifest-flow helper (tools/github-app.mjs). No network: fetch is stubbed.
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { buildManifest, checkKeyPath, convert, fingerprint, formPage, PERMISSIONS, REPO_ROOT, summary } from './github-app.mjs';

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
  const s = summary({ id: 42, slug: 'zuz-autopilot', pem: '-----BEGIN RSA PRIVATE KEY-----secret', owner: { login: 'bitach-igp' } }, 'C:\\keys\\a.pem');
  assert.equal(s.bot_login, 'zuz-autopilot[bot]');
  assert.equal(s.install_url, 'https://github.com/apps/zuz-autopilot/installations/new');
  assert.equal(s.key_fingerprint, fingerprint('-----BEGIN RSA PRIVATE KEY-----secret'));
  assert.doesNotMatch(JSON.stringify(s), /PRIVATE KEY|secret/);
});
