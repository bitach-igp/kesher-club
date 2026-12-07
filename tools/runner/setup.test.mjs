// Tests for tools/runner/setup.sh (T-1203): the bootstrap of the self-hosted Actions runner parses (`bash -n`), pins the runner
// version with the SHA-256 GitHub publishes for it and checks it, never pipes a download into a shell, never takes the registration
// token from argv, keeps the runner user out of sudo, cron and /usr/local/bin, turns SSH passwords off, installs the job hooks, and
// registers instance 1 with the `zuz-serial` label that ci.yml's host-port jobs ask for. The job-completed hook is also run against
// a stub `docker` to check what it removes. Run by the root `pnpm test`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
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
});

test('no download is piped into a shell', () => {
  assert.doesNotMatch(code, /(curl|wget)[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/);
  assert.doesNotMatch(code, /(ba|z|da)?sh\s+(-c\s+)?["']?\$\((curl|wget)/);
  assert.doesNotMatch(code, /(ba|da)?sh\s+<\(\s*(curl|wget)/);
});

test('the runner user gets the docker group only: no sudo, no cron, no writable /usr/local/bin, no AWS CLI or credentials', () => {
  assert.match(code, /usermod --groups docker "\$RUNNER_USER"/);
  assert.doesNotMatch(code, /usermod[^\n]*\bsudo\b/);
  assert.doesNotMatch(code, /NOPASSWD/);
  assert.match(code, /\/etc\/cron\.deny/);
  assert.match(code, /chown root:root \/usr\/local\/bin\nchmod 0755 \/usr\/local\/bin/);
  assert.doesNotMatch(code, /chmod 2?77[0-7] \/usr\/local\/bin|chgrp[^\n]*\/usr\/local\/bin/);
  assert.doesNotMatch(code, /awscli\.amazonaws\.com|aws\/install/, 'no self-hosted job calls aws, so the CLI is not installed');
  assert.doesNotMatch(code, /AWS_(ACCESS_KEY_ID|SECRET_ACCESS_KEY|SESSION_TOKEN)|\.aws\/credentials/);
});

test('the registration token comes from the environment or stdin, never argv, and is never written', () => {
  assert.match(code, /TOKEN="\$\{RUNNER_TOKEN:-\}"/);
  assert.match(code, /read -rs -p "Runner registration token: " TOKEN/);
  assert.match(code, /\[ "\$#" -le 1 \] \|\| usage\nCOUNT="\$\{1:-3\}"/, 'the only argument is the instance count');
  assert.doesNotMatch(code, /--token/, 'config.sh gets the token through ACTIONS_RUNNER_INPUT_TOKEN, not argv');
  assert.match(code, /ACTIONS_RUNNER_INPUT_TOKEN="\$TOKEN" runuser -u "\$RUNNER_USER" -- \.\/config\.sh/);
  assert.doesNotMatch(code, /(echo|printf)[^\n]*\$TOKEN|\$TOKEN"?\s*>/, 'the registration token is never written to a file');
});

test('sshd accepts keys only, and the script refuses to lock out a machine with no key', () => {
  assert.match(code, /^PasswordAuthentication no$/m);
  assert.match(code, /^KbdInteractiveAuthentication no$/m);
  assert.match(code, /sshd_config\.d\/00-zuz-runner\.conf/);
  assert.match(code, /authorized_keys -size \+0/);
  assert.match(code, /sshd -t/);
});

test('instances, labels, hook, firewall, upgrades and prune are all set up', () => {
  assert.match(code, /COUNT="\$\{1:-3\}"/, 'three instances by default');
  assert.match(code, /LABELS="zuz"/);
  assert.match(code, /SERIAL_LABEL="zuz-serial"/);
  assert.match(code, /\[ "\$i" -eq 1 \] && labels="\$\{LABELS\},\$\{SERIAL_LABEL\}"/, 'only instance 1 takes zuz-serial');
  assert.match(code, /Environment=ACTIONS_RUNNER_HOOK_JOB_STARTED=\$\{HOOK_DIR\}\/job-started\.sh/);
  assert.match(code, /Environment=ACTIONS_RUNNER_HOOK_JOB_COMPLETED=\$\{HOOK_DIR\}\/job-completed\.sh/);
  assert.match(code, /Environment=HOME=\$\{RUNNER_HOME\}\/home-\$\{i\}/, 'each instance has its own HOME');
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

/** The body of the heredoc that writes ${HOOK_DIR}/<name>.sh. */
function hookBody(name) {
  const lines = text.split('\n');
  const start = lines.findIndex((l) => l === `cat >"\${HOOK_DIR}/${name}.sh" <<'HOOK'`);
  assert.notEqual(start, -1, `setup.sh writes ${name}.sh`);
  const end = lines.indexOf('HOOK', start + 1);
  return lines.slice(start + 1, end).join('\n') + '\n';
}

test('the hooks parse and are shellcheck-clean when shellcheck is installed', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zuz-hooks-'));
  for (const name of ['lib', 'job-started', 'job-completed']) {
    const file = path.join(dir, `${name}.sh`);
    fs.writeFileSync(file, hookBody(name));
    const r = spawnSync('bash', ['-n', file], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    if (spawnSync('shellcheck', ['--version']).status === 0) {
      const sc = spawnSync('shellcheck', [file], { encoding: 'utf8' });
      assert.equal(sc.status, 0, sc.stdout + sc.stderr);
    } else t.diagnostic('shellcheck not installed');
  }
  fs.rmSync(dir, { recursive: true, force: true });
});

test('job-completed removes what the job started and leaves other instances\' containers alone', () => {
  const body = hookBody('job-completed');
  // Snapshot diff: a container that appeared during the job is removed unless it mounts another instance's work dir or sits on a
  // runner-made network; any container mounting this instance's work dir is removed; `rm -f` also stops --restart=always ones.
  assert.match(body, /docker rm -f -v "\$id"/);
  assert.match(body, /grep -qx "\$id" "\$\{state\}\/containers"/);
  assert.match(body, /actions-runner-\[0-9\]\+\/_work/);
  assert.match(body, /\|net:github_network_/);
  assert.match(body, /docker network rm "\$id"/);
  assert.match(body, /docker volume rm "\$v"/);
  assert.match(body, /kill -9 "\$pid"/, 'orphaned processes in the instance cgroup are killed');
  assert.match(body, /find -P "\$home" -xdev -mindepth 1 -delete/);
  assert.match(body, /find -P "\$base" -mindepth 1 -maxdepth 1 ! -name 'actions-runner-\*' ! -name 'home-\*'/, 'the shared home is cleaned too');
  assert.doesNotMatch(body, /docker (container|network) prune/, 'a global prune would race with other instances');
  assert.doesNotMatch(body, /\brm -r|ZUZ_RUNNER_INSTANCE/, 'no rm -r, and the instance never comes from the job environment');
  assert.doesNotMatch(body, /docker run[^\n]* -v /, 'the root fallback mounts with --mount, not -v');
  assert.match(body, /--mount "type=bind,source=\$\{base\},target=\/r"/);
  assert.match(body, /alpine:3\.22@sha256:[0-9a-f]{64}/, 'the fallback image is pinned by digest');
});

// --- The job-completed hook run for real against a scratch tree, a stub `docker` and stub `systemctl`. -------------------------
const UNIT = 'actions.runner.bitach-igp-zuzime.host-zuz-1.service';

/** Builds a scratch machine: /home/runner with two instances, state dirs, the unit drop-in and a cgroup file. */
function scratch({ instance = '1', cgroup = `0::/system.slice/${UNIT}` } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'zuz-hook-')));
  const base = path.join(root, 'home/runner');
  const put = (rel, body = 'x') => {
    const f = path.join(root, rel);
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, body);
    return f;
  };
  for (const n of ['1', '2']) {
    put(`home/runner/actions-runner-${n}/.runner`);
    put(`home/runner/actions-runner-${n}/_work/zuzime/zuzime/src.txt`);
    put(`home/runner/actions-runner-${n}/_work/_temp/step.sh`);
    put(`home/runner/home-${n}/.gitconfig`);
    fs.mkdirSync(path.join(root, `var/lib/zuz-runner/${n}`), { recursive: true });
  }
  put('home/runner/.gitconfig');
  put('victim/keep.txt');
  put('victim/_work/keep.txt');
  put(`etc/systemd/system/${UNIT}.d/zuz.conf`, `[Service]\nEnvironment=ZUZ_RUNNER_INSTANCE=${instance}\n`);
  put('cgroup', `${cgroup}\n`);
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  const log = path.join(root, 'calls.log');
  for (const tool of ['docker', 'rm', 'systemctl']) {
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh\necho "${tool} $*" >> "${log}"\nexit 0\n`, { mode: 0o755 });
  }
  const lib = hookBody('lib')
    .replace('ZUZ_BASE="/home/runner"', `ZUZ_BASE="${base}"`)
    .replace('ZUZ_STATE="/var/lib/zuz-runner"', `ZUZ_STATE="${root}/var/lib/zuz-runner"`)
    .replace('ZUZ_UNITS="/etc/systemd/system"', `ZUZ_UNITS="${root}/etc/systemd/system"`)
    .replace('ZUZ_CGROUP_FILE="/proc/self/cgroup"', `ZUZ_CGROUP_FILE="${root}/cgroup"`)
    .replace('ZUZ_ROOT_UID=0', `ZUZ_ROOT_UID=${process.getuid()}`);
  fs.writeFileSync(path.join(root, 'lib.sh'), lib);
  const hook = path.join(root, 'job-completed.sh');
  fs.writeFileSync(hook, hookBody('job-completed').replace('. /opt/zuz-runner/lib.sh', `. "${root}/lib.sh"`));
  const run = (env = {}) =>
    spawnSync('bash', [hook], { encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, ...env } });
  const calls = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '');
  const exists = (rel) => fs.existsSync(path.join(root, rel));
  return { root, base, run, calls, exists, cleanup: () => fs.rmSync(root, { recursive: true, force: true }) };
}

/** Everything the refused cases must leave in place. */
function assertUntouched(m, why) {
  assert.equal(m.calls(), '', `${why}: neither docker nor rm may be called`);
  assert.ok(m.exists('victim/keep.txt') && m.exists('victim/_work/keep.txt'), `${why}: the symlink target was touched`);
  assert.ok(m.exists('home/runner/.gitconfig'), `${why}: the shared home was cleaned`);
  assert.ok(m.exists('home/runner/actions-runner-2/_work/zuzime/zuzime/src.txt'), `${why}: instance 2's work dir was touched`);
  assert.ok(m.exists('home/runner/home-2/.gitconfig'), `${why}: instance 2's HOME was touched`);
}

test('job-completed cleans its own instance and nothing else', () => {
  const m = scratch();
  try {
    const r = m.run({ ZUZ_RUNNER_INSTANCE: '2' }); // a job-set environment value is ignored: the drop-in says 1
    assert.equal(r.status, 0, r.stderr);
    assert.ok(!m.exists('home/runner/actions-runner-1/_work/zuzime'), 'the work dir is emptied');
    assert.ok(m.exists('home/runner/actions-runner-1/_work/_temp'), 'the _temp directory itself stays');
    assert.ok(!m.exists('home/runner/actions-runner-1/_work/_temp/step.sh'));
    assert.ok(!m.exists('home/runner/home-1/.gitconfig'), "the instance's HOME is emptied");
    assert.ok(!m.exists('home/runner/.gitconfig'), 'the shared home is cleaned');
    assert.ok(m.exists('home/runner/actions-runner-1/.runner'), "the runner's own files stay");
    assert.ok(m.exists('home/runner/actions-runner-2/_work/zuzime/zuzime/src.txt'), "instance 2's work dir stays");
    assert.ok(m.exists('home/runner/home-2/.gitconfig'), "instance 2's HOME stays");
    assert.ok(m.exists('victim/keep.txt'));
    assert.doesNotMatch(m.calls(), /^rm |^docker run /m, 'nothing left for the root fallback, and no rm');
  } finally {
    m.cleanup();
  }
});

for (const bad of ['1/../../..', '', '0', 'abc', '100', '1 2']) {
  test(`job-completed refuses the instance value ${JSON.stringify(bad)} and touches nothing`, () => {
    const m = scratch({ instance: bad });
    try {
      const r = m.run();
      assert.equal(r.status, 0);
      assert.match(r.stderr, /cannot tell which runner instance this is; cleaning nothing/);
      assertUntouched(m, `instance ${JSON.stringify(bad)}`);
      assert.ok(m.exists('home/runner/actions-runner-1/_work/zuzime/zuzime/src.txt'));
    } finally {
      m.cleanup();
    }
  });
}

test('job-completed refuses a unit that is not a runner service, and a drop-in that is not root-owned or is a symlink', () => {
  const notRunner = scratch({ cgroup: '0::/user.slice/user-1000.slice/session-1.scope' });
  try {
    notRunner.run();
    assertUntouched(notRunner, 'a non-runner cgroup');
  } finally {
    notRunner.cleanup();
  }
  const linked = scratch();
  try {
    const conf = path.join(linked.root, `etc/systemd/system/${UNIT}.d/zuz.conf`);
    fs.renameSync(conf, `${conf}.real`);
    fs.symlinkSync(`${conf}.real`, conf);
    linked.run();
    assertUntouched(linked, 'a symlinked drop-in');
  } finally {
    linked.cleanup();
  }
  if (process.getuid() === 0) {
    const foreign = scratch();
    try {
      fs.chownSync(path.join(foreign.root, `etc/systemd/system/${UNIT}.d/zuz.conf`), 65534, 65534);
      foreign.run();
      assertUntouched(foreign, 'a drop-in not owned by root');
    } finally {
      foreign.cleanup();
    }
  }
});

for (const [what, rel] of [
  ['the _work dir', 'home/runner/actions-runner-1/_work'],
  ['the instance HOME', 'home/runner/home-1'],
  ['the actions-runner-1 parent', 'home/runner/actions-runner-1'],
]) {
  test(`job-completed touches nothing when ${what} is a symlink`, () => {
    const m = scratch();
    try {
      const p = path.join(m.root, rel);
      fs.rmSync(p, { recursive: true, force: true });
      fs.symlinkSync(path.join(m.root, 'victim'), p);
      const r = m.run();
      assert.equal(r.status, 0);
      assert.match(r.stderr, /is not a plain directory; cleaning nothing/);
      assertUntouched(m, `symlinked ${what}`);
    } finally {
      m.cleanup();
    }
  });
}

test('job-completed touches nothing when /home/runner itself is a symlink', () => {
  const m = scratch();
  try {
    const real = path.join(m.root, 'home/runner-real');
    fs.renameSync(m.base, real);
    fs.symlinkSync(real, m.base);
    assert.equal(m.run().status, 0);
    assert.equal(m.calls(), '');
    assert.ok(fs.existsSync(path.join(real, 'home-1/.gitconfig')) && fs.existsSync(path.join(real, '.gitconfig')));
  } finally {
    m.cleanup();
  }
});
