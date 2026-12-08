// Tests for tools/release (T-0049). Run with `node --test tools/release/*.test.mjs` (the root `pnpm test` does).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { applyIgnoreList, parseDay, validateIgnoreList } from './ignore-list.mjs';
import { parseArgs, run } from './check-findings.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const TODAY = '2026-11-10';
const entry = (over = {}) => ({
  id: 'CVE-2026-0001',
  image: 'zuz/api',
  reason: 'not reachable: the library is only used at build time',
  owner: '@zvi',
  signedOn: '2026-11-05',
  expires: '2026-12-05',
  ...over,
});

test('the committed ignore list is well formed', () => {
  const doc = JSON.parse(fs.readFileSync(path.join(root, '.github/security/image-scan-ignore.json'), 'utf8'));
  assert.deepEqual(validateIgnoreList(doc, TODAY), []);
});

test('parseDay accepts real dates only', () => {
  assert.equal(parseDay('2026-02-30'), null);
  assert.equal(parseDay('2026-2-3'), null);
  assert.equal(parseDay(20261105), null);
  assert.notEqual(parseDay('2026-02-28'), null);
});

test('a well formed 30-day entry passes; 31 days fails', () => {
  assert.deepEqual(validateIgnoreList({ entries: [entry()] }, TODAY), []);
  const long = validateIgnoreList({ entries: [entry({ expires: '2026-12-06' })] }, TODAY);
  assert.equal(long.length, 1);
  assert.match(long[0], /more than 30 days/);
});

test('malformed entries fail', () => {
  assert.ok(validateIgnoreList(null, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: 'x' }, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: [entry({ owner: 'zvi' })] }, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: [entry({ reason: ' ' })] }, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: [entry({ expires: 'soon' })] }, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: [entry({ expires: '2026-11-01' })] }, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: [entry({ signedOn: '2026-11-20', expires: '2026-11-25' })] }, TODAY).length > 0);
  assert.ok(validateIgnoreList({ entries: [{ ...entry(), extra: 1 }] }, TODAY).length > 0);
  const noId = entry();
  delete noId.id;
  assert.ok(validateIgnoreList({ entries: [noId] }, TODAY).length > 0);
});

test('an active entry excuses its finding; an expired one does not; the image must match', () => {
  const doc = { entries: [entry(), entry({ id: 'CVE-2026-0002', signedOn: '2026-10-01', expires: '2026-10-31' }), entry({ id: 'CVE-2026-0003', image: 'zuz/worker' }), entry({ id: 'CVE-2026-0004', image: '*' })] };
  assert.deepEqual(validateIgnoreList(doc, TODAY), []);
  const findings = ['CVE-2026-0001', 'CVE-2026-0002', 'CVE-2026-0003', 'CVE-2026-0004', 'CVE-2026-0005'].map((id) => ({ id }));
  const { ignored, blocking } = applyIgnoreList(doc, 'zuz/api', findings, TODAY);
  assert.deepEqual(ignored.map((f) => f.id), ['CVE-2026-0001', 'CVE-2026-0004']);
  assert.deepEqual(blocking.map((f) => f.id), ['CVE-2026-0002', 'CVE-2026-0003', 'CVE-2026-0005']);
});

test('an entry is still in force on its expiry day', () => {
  const doc = { entries: [entry({ expires: TODAY })] };
  assert.equal(applyIgnoreList(doc, 'zuz/api', [{ id: 'CVE-2026-0001' }], TODAY).blocking.length, 0);
  assert.equal(applyIgnoreList(doc, 'zuz/api', [{ id: 'CVE-2026-0001' }], '2026-11-11').blocking.length, 1);
});

test('the CLI exit codes', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-gate-'));
  const write = (name, value) => {
    const file = path.join(dir, name);
    fs.writeFileSync(file, typeof value === 'string' ? value : JSON.stringify(value));
    return file;
  };
  const list = write('ignore.json', { entries: [entry()] });
  const none = write('none.json', []);
  const excused = write('excused.json', [{ id: 'CVE-2026-0001' }]);
  const bad = write('bad.json', [{ id: 'CVE-2026-9999', package: 'openssl', fixedIn: '3.0.1' }]);
  assert.equal(run({ ignore: list, today: TODAY }).code, 0);
  assert.equal(run({ ignore: list, image: 'zuz/api', findings: none, today: TODAY }).code, 0);
  assert.equal(run({ ignore: list, image: 'zuz/api', findings: excused, today: TODAY }).code, 0);
  const blocked = run({ ignore: list, image: 'zuz/api', findings: bad, today: TODAY });
  assert.equal(blocked.code, 1);
  assert.match(blocked.lines.join('\n'), /CVE-2026-9999 in openssl \(fixed in 3\.0\.1\)/);
  assert.equal(run({ ignore: write('malformed.json', '{nope'), today: TODAY }).code, 1);
  assert.equal(run({ ignore: write('long.json', { entries: [entry({ expires: '2027-01-01' })] }), today: TODAY }).code, 1);
  assert.equal(run({ ignore: path.join(dir, 'missing.json'), today: TODAY }).code, 1);
  assert.equal(run({ today: TODAY }).code, 2);
});

test('every Dockerfile builds from the same digest-pinned node base', () => {
  const files = ['apps/api', 'apps/worker', 'apps/admin', 'apps/console', 'tools/migrate'].map((d) => path.join(root, d, 'Dockerfile'));
  const refs = new Set();
  for (const file of files) {
    const text = fs.readFileSync(file, 'utf8');
    const nodeFroms = [...text.matchAll(/^FROM\s+(node:\S+)/gm)].map((m) => m[1]);
    assert.ok(nodeFroms.length > 0, `${file} has no node FROM`);
    for (const ref of nodeFroms) refs.add(ref);
  }
  assert.equal(refs.size, 1, `the Dockerfiles use different bases: ${[...refs].join(', ')}`);
  assert.match([...refs][0], /^node:22\.22\.0-bookworm-slim@sha256:[0-9a-f]{64}$/);
});

test('admin and console build @zuz/tokens before the app', () => {
  for (const app of ['admin', 'console']) {
    const text = fs.readFileSync(path.join(root, 'apps', app, 'Dockerfile'), 'utf8');
    assert.ok(text.indexOf('pnpm --filter @zuz/tokens build') > 0, `${app} must build tokens`);
    assert.ok(text.indexOf('pnpm --filter @zuz/tokens build') < text.indexOf(`pnpm --filter @zuz/${app} build`));
  }
});

test('ids and images are checked for typos', () => {
  assert.deepEqual(validateIgnoreList({ entries: [entry({ id: 'GHSA-cfgh-2345-wxrv' }), entry({ image: '*' })] }, TODAY), []);
  assert.equal(validateIgnoreList({ entries: [entry({ id: 'cve-2026-0001' })] }, TODAY).length, 1);
  assert.equal(validateIgnoreList({ entries: [entry({ id: 'CVE-26-1' })] }, TODAY).length, 1);
  assert.equal(validateIgnoreList({ entries: [entry({ image: 'zuz/apii' })] }, TODAY).length, 1);
});

test('--help prints the usage and exits 0', () => {
  const r = run(parseArgs(['--help']));
  assert.equal(r.code, 0);
  assert.match(r.lines[0], /usage:/);
});

test('a failing check fails a `| tee` pipeline under pipefail, as the release step does (regression)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'scan-pipe-'));
  const ignore = path.join(dir, 'ignore.json');
  const findings = path.join(dir, 'findings.json');
  fs.writeFileSync(ignore, '{"entries":[]}');
  fs.writeFileSync(findings, '[{"id":"CVE-2026-9999"}]');
  const cli = path.join(root, 'tools/release/check-findings.mjs');
  const pipeline = `node "${cli}" --ignore "${ignore}" --image zuz/api --findings "${findings}" | tee /dev/null`;
  assert.equal(spawnSync('bash', ['-e', '-c', pipeline]).status, 0, 'without pipefail the failure is lost');
  assert.notEqual(spawnSync('bash', ['-e', '-c', `set -o pipefail; ${pipeline}`]).status, 0);
});

test('the release workflow keeps pipefail and the enhanced-scanning guard on its gate steps', () => {
  const yml = fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
  const step = (name) => {
    const start = yml.indexOf(`- name: ${name}`);
    assert.ok(start > 0, `step "${name}" is missing`);
    const next = yml.indexOf('\n      - ', start + 1);
    return yml.slice(start, next > 0 ? next : undefined);
  };
  assert.match(step('Fail on critical findings that have a fix'), /set -o pipefail/);
  assert.match(step('Fail on critical findings that have a fix'), /PARTIAL/);
  assert.match(step('Fail on critical findings that have a fix'), /SUPPRESSED/);
  assert.match(step('Attach the SBOM to the ECR image'), /set -o pipefail/);
  assert.match(step('Attach the SBOM to the ECR image'), /-gt 0/);
  assert.match(step('Require enhanced scanning on the registry'), /get-registry-scanning-configuration/);
});

// T-0095: release on merge. The repo has no YAML dependency, so the workflow is read by indentation, as deploy-workflow.test.mjs does,
// for exactly the layout release.yml uses.
const releaseYml = () => fs.readFileSync(path.join(root, '.github/workflows/release.yml'), 'utf8');
/** The lines under `header` (at `indent` spaces) up to the next line at that indent or shallower; comments and blanks skipped. */
const yamlBlock = (text, header, indent) => {
  const lines = text.split('\n');
  const start = lines.indexOf(`${' '.repeat(indent)}${header}`);
  assert.notEqual(start, -1, `missing ${header}`);
  const out = [];
  for (const l of lines.slice(start + 1)) {
    if (l.trim() === '' || l.trimStart().startsWith('#')) continue;
    if (l.length - l.trimStart().length <= indent) break;
    out.push(l);
  }
  return out;
};
/** A step's text, from its `- name:` line to the next step of the same job. */
const releaseStep = (text, name) => {
  const start = text.indexOf(`- name: ${name}`);
  assert.ok(start > 0, `step "${name}" is missing`);
  const next = text.indexOf('\n      - ', start + 1);
  return text.slice(start, next > 0 ? next : undefined);
};

test('T-0095: release runs on every push to main except docs-only changes, and can still be started by hand', () => {
  const on = yamlBlock(releaseYml(), 'on:', 0);
  assert.deepEqual(on.filter((l) => /^ {2}\S/.test(l)), ['  push:', '  workflow_dispatch:']);
  const push = yamlBlock(on.join('\n'), 'push:', 2);
  assert.deepEqual(push.filter((l) => /^ {4}\S/.test(l)), ['    branches: [main]', '    paths-ignore:']);
  const ignored = yamlBlock(push.join('\n'), 'paths-ignore:', 4).map((l) => l.trim().replace(/^- /, '').replace(/^"(.*)"$/, '$1'));
  assert.deepEqual(ignored, ['specs/**', 'docs/**', 'handoff/**', 'review/**', '**/*.md']);
  // No other trigger: not pull_request (a pull request's code never reaches the registry), not a schedule.
  assert.doesNotMatch(on.join('\n'), /pull_request|schedule|workflow_run/);
  assert.match(yamlBlock(on.join('\n'), 'workflow_dispatch:', 2).join('\n'), /ref:[\s\S]*required: true/);
});

test('T-0095: resolve builds github.sha on push and inputs.ref when dispatched, and still refuses a commit not on main', () => {
  const yml = releaseYml();
  const resolve = yamlBlock(yml, 'resolve:', 2).join('\n');
  const REF = "${{ github.event_name == 'push' && github.sha || inputs.ref }}";
  // The checkout and the resolution both take the one expression; no bare inputs.ref is left to be empty on push.
  assert.equal(resolve.split(REF).length - 1, 2, 'the checkout ref and REF both use the push-or-dispatch expression');
  assert.doesNotMatch(resolve.replaceAll(REF, ''), /inputs\.ref/);
  const commit = releaseStep(yml, 'Resolve the ref and require it on main');
  assert.match(commit, /REF: \$\{\{ github\.event_name == 'push' && github\.sha \|\| inputs\.ref \}\}/);
  assert.match(commit, /git merge-base --is-ancestor "\$sha" origin\/main/);
  assert.match(commit, /is not on main[\s\S]*exit 1/);
  assert.match(commit, /tag=sha-\$\{sha:0:12\}/);
  // On push the run's ref is main (the trigger allows no other branch), so the main-only check holds for both events.
  assert.match(releaseStep(yml, 'Require a run from main and the AWS variables'), /"\$GITHUB_REF" != "refs\/heads\/main"/);
});

test('T-0095: the region is the AWS_REGION repository variable, required up front, and no region is written in the file', () => {
  const yml = releaseYml();
  assert.doesNotMatch(yml, /\b[a-z]{2}-(?:north|south|east|west|central|northeast|southeast|northwest|southwest)-\d\b/);
  assert.doesNotMatch(yml, /env\.AWS_REGION/);
  assert.doesNotMatch(yml, /^env:/m);
  const regions = [...yml.matchAll(/aws-region: (.*)$/gm)].map((m) => m[1]);
  assert.ok(regions.length > 0);
  for (const r of regions) assert.equal(r, '${{ vars.AWS_REGION }}');
  const guard = releaseStep(yml, 'Require a run from main and the AWS variables');
  assert.match(guard, /REGION: \$\{\{ vars\.AWS_REGION \}\}/);
  assert.match(guard, /-z "\$REGION"/);
  assert.match(guard, /AWS_REGION/);
});

test('T-0095: one release per commit at a time, never cancelled, and no commit dropped as a superseded pending run', () => {
  const concurrency = yamlBlock(releaseYml(), 'concurrency:', 0).map((l) => l.trim());
  assert.deepEqual(concurrency, ["group: release-${{ github.event_name == 'push' && github.sha || inputs.ref }}", 'cancel-in-progress: false']);
  // T-0030's single `release` group kept only the newest pending run, so a burst of merges would have skipped commits.
  assert.doesNotMatch(releaseYml(), /^ {2}group: release$/m);
});

test('T-0095: the image job serialises per resolved commit and image, so a dispatch of `main` and the push run never race to push one tag', () => {
  const image = yamlBlock(releaseYml(), 'image:', 2).join('\n');
  const concurrency = yamlBlock(image, 'concurrency:', 4).map((l) => l.trim());
  assert.deepEqual(concurrency, ['group: release-${{ needs.resolve.outputs.sha }}-${{ matrix.app }}', 'cancel-in-progress: false']);
});

test('T-0095: the summary still prints the tag and exposes it as a job output', () => {
  const yml = releaseYml();
  assert.match(yamlBlock(yml, 'summary:', 2).join('\n'), /outputs:\n\s+tag: \$\{\{ needs\.resolve\.outputs\.tag \}\}/);
  assert.match(releaseStep(yml, 'Print the tag for terraform apply'), /image_tag=\$\{TAG\}/);
});

// T-0086: release.yml runs as its own role, zuz-github-release, the only role that may push to the release repositories (zuz/*); the
// non-prod role, which every pull-request preview job assumes, no longer pushes a release image.
test('T-0086: every role-to-assume in release.yml is AWS_RELEASE_ROLE_ARN, and AWS_CI_ROLE_ARN appears nowhere in the file', () => {
  const yml = releaseYml();
  const roles = [...yml.matchAll(/role-to-assume: (.*)$/gm)].map((m) => m[1]);
  assert.ok(roles.length > 0, 'release.yml assumes a role');
  for (const r of roles) assert.equal(r, '${{ vars.AWS_RELEASE_ROLE_ARN }}');
  assert.doesNotMatch(yml, /AWS_CI_ROLE_ARN/);
  assert.doesNotMatch(yml, /AWS_CI_ROLE_PROD_ARN|AWS_STAGING_DEPLOY_ROLE_ARN/);
});

test('T-0086: resolve requires AWS_RELEASE_ROLE_ARN before anything is built', () => {
  const guard = releaseStep(releaseYml(), 'Require a run from main and the AWS variables');
  assert.match(guard, /ROLE: \$\{\{ vars\.AWS_RELEASE_ROLE_ARN \}\}/);
  assert.match(guard, /-z "\$ROLE"/);
  assert.match(guard, /Set the repository variables AWS_RELEASE_ROLE_ARN,/);
  // The guard is in resolve, which every image job needs.
  assert.ok(yamlBlock(releaseYml(), 'resolve:', 2).join('\n').includes('vars.AWS_RELEASE_ROLE_ARN'));
  assert.match(yamlBlock(releaseYml(), 'image:', 2).join('\n'), /^ {4}needs: resolve$/m);
});

test('T-0086: release pushes only to the release repositories zuz/<app>, never to a preview repository', () => {
  const yml = releaseYml();
  const tags = [...yml.matchAll(/^\s+tags: (.*)$/gm)].map((m) => m[1]);
  assert.deepEqual(tags, ['${{ steps.ecr.outputs.registry }}/zuz/${{ matrix.app }}:${{ env.TAG }}']);
  assert.doesNotMatch(yml, /zuz-preview/);
});
