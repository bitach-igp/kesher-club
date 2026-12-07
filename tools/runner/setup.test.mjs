// Tests for tools/runner/setup.sh (T-1203): the bootstrap of the self-hosted Actions runner parses (`bash -n`), pins the runner
// version with the SHA-256 GitHub publishes for it and checks it, never pipes a download into a shell, keeps the runner user out of
// sudo, and registers instance 1 with the `zuz-serial` label that ci.yml's host-port jobs ask for. Run by the root `pnpm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, 'setup.sh');
const text = fs.readFileSync(script, 'utf8');
const code = text
  .split('\n')
  .filter((l) => !l.trimStart().startsWith('#'))
  .join('\n');

test('setup.sh parses with bash -n', () => {
  const r = spawnSync('bash', ['-n', script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
});

test('the runner version and its SHA-256 are pinned and checked', () => {
  const version = /^RUNNER_VERSION="(\d+\.\d+\.\d+)"$/m.exec(text);
  const sha = /^RUNNER_SHA256="([0-9a-f]{64})"$/m.exec(text);
  assert.ok(version, 'RUNNER_VERSION="x.y.z" is pinned');
  assert.ok(sha, 'RUNNER_SHA256 is a 64-hex digest');
  assert.match(code, /actions-runner-linux-x64-\$\{RUNNER_VERSION\}\.tar\.gz/);
  assert.match(code, /fetch_verified "https:\/\/github\.com\/actions\/runner\/releases\/download\/v\$\{RUNNER_VERSION\}[^\n]*\\\n\s*"\$RUNNER_SHA256"/);
  assert.match(code, /sha256sum -c/);
  assert.match(text, /^AWSCLI_SHA256="[0-9a-f]{64}"$/m, 'the AWS CLI zip is pinned by digest too');
});

test('no download is piped into a shell', () => {
  assert.doesNotMatch(code, /(curl|wget)[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/);
  assert.doesNotMatch(code, /(ba|z|da)?sh\s+(-c\s+)?["']?\$\((curl|wget)/);
  assert.doesNotMatch(code, /(ba|da)?sh\s+<\(\s*(curl|wget)/);
});

test('the runner user gets the docker group and no sudo; no AWS credentials are written', () => {
  assert.match(code, /usermod --groups docker "\$RUNNER_USER"/);
  assert.doesNotMatch(code, /usermod[^\n]*\bsudo\b/);
  assert.doesNotMatch(code, /NOPASSWD/);
  assert.doesNotMatch(code, /AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)|\.aws\/credentials/);
  assert.doesNotMatch(code, /echo[^\n]*\$TOKEN|\$TOKEN[^\n]*>>?/, 'the registration token is never written to a file');
});

test('instances, labels, hook, firewall, upgrades and prune are all set up', () => {
  assert.match(code, /COUNT="\$\{2:-3\}"/, 'three instances by default');
  assert.match(code, /LABELS="zuz"/);
  assert.match(code, /SERIAL_LABEL="zuz-serial"/);
  assert.match(code, /\[ "\$i" -eq 1 \] && labels="\$\{LABELS\},\$\{SERIAL_LABEL\}"/, 'only instance 1 takes zuz-serial');
  assert.match(code, /ACTIONS_RUNNER_HOOK_JOB_COMPLETED=/);
  assert.match(code, /svc\.sh install "\$RUNNER_USER"/);
  assert.match(code, /ufw default deny incoming/);
  assert.match(code, /ufw allow OpenSSH/);
  assert.match(code, /APT::Periodic::Unattended-Upgrade "1";/);
  assert.match(code, /docker system prune -af --volumes/);
  assert.match(code, /"ip": "127\.0\.0\.1"/, 'published container ports stay on loopback (Docker bypasses ufw)');
  assert.match(code, /https:\/\/download\.docker\.com\/linux\/ubuntu/);
});

test('setup.sh is shellcheck-clean when shellcheck is installed', (t) => {
  const probe = spawnSync('shellcheck', ['--version'], { encoding: 'utf8' });
  if (probe.status !== 0) {
    t.skip('shellcheck is not installed');
    return;
  }
  const r = spawnSync('shellcheck', [script], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stdout + r.stderr);
});
