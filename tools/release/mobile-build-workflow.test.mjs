// Pins .github/workflows/mobile-build.yml (T-0058). Run with `node --test tools/release/*.test.mjs` (the root `pnpm test` does). The repo has
// no YAML dependency, so the workflow is read as text and by indentation. The properties that matter: an Expo token that builds and signs
// the app is never reachable from a pull request or a fork or a branch push, builds come from main, the token is one secret read on one step,
// inputs never go inside a script, actions are pinned like ci.yml pins them, and no credential or token is written in the repo.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const workflow = read('.github/workflows/mobile-build.yml');
const lines = workflow.split('\n').filter((l) => !l.trimStart().startsWith('#'));
const code = lines.join('\n');
const indentOf = (l) => l.length - l.trimStart().length;

/** Lines nested under a header line at the given indent (blank lines kept out). */
function under(header, indent, from = lines) {
  const start = from.findIndex((l) => l === `${' '.repeat(indent)}${header}`);
  assert.notEqual(start, -1, `missing ${header}`);
  const out = [];
  for (let i = start + 1; i < from.length; i += 1) {
    if (from[i].trim() !== '' && indentOf(from[i]) <= indent) break;
    if (from[i].trim() !== '') out.push(from[i]);
  }
  return out;
}

test('starts only by hand or by a release tag: never a pull request, a branch push, or anything a fork or another workflow can trigger', () => {
  const triggers = under('on:', 0).filter((l) => indentOf(l) === 2).map((l) => l.trim().replace(/:$/, ''));
  assert.deepEqual(triggers.sort(), ['push', 'workflow_dispatch']);
  assert.doesNotMatch(code, /pull_request|pull_request_target|workflow_run|issue_comment|repository_dispatch|schedule:/);
  const push = under('push:', 2);
  assert.deepEqual(push, ['    tags:', "      - 'mobile-v*.*.*'"], 'push is for tags only');
  assert.doesNotMatch(code, /branches:/);
});

test('permissions are read-only and explicit', () => {
  assert.deepEqual(under('permissions:', 0), ['  contents: read']);
  assert.doesNotMatch(code, /(contents|id-token|actions|pull-requests|packages|issues|security-events): write|write-all/);
});

test('the job refuses a fork, has a timeout, and takes the token from a GitHub environment (production behind its own approval gate)', () => {
  const job = under('build:', 2);
  assert.ok(job.includes('    if: ${{ !github.event.repository.fork }}'));
  assert.ok(job.some((l) => /^ {4}timeout-minutes: \d+$/.test(l)));
  const env = job.find((l) => l.startsWith('    environment:'));
  assert.ok(env, 'no environment');
  assert.match(env, /mobile-prod/);
  assert.match(env, /mobile-staging/);
  assert.match(env, /github\.event_name == 'push' \|\| inputs\.profile == 'production'/);
});

test('the Expo token is one secret, EXPO_TOKEN, read only on the steps that check it and queue the build', () => {
  const secrets = [...code.matchAll(/secrets\.([A-Za-z0-9_]+)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(secrets)], ['EXPO_TOKEN']);
  assert.equal(secrets.length, 2);
  // Not a job-level or workflow-level env: only a step's own env holds it.
  for (const l of under('env:', 0)) assert.doesNotMatch(l, /secrets\./);
  for (const l of under('env:', 4, under('build:', 2))) assert.doesNotMatch(l, /secrets\./);
  assert.doesNotMatch(code, /echo[^\n]*\$\{?EXPO_TOKEN|set -x|--verbose|ACTIONS_STEP_DEBUG/);
});

test('an input never reaches a script through ${{ }}: shell steps read it from env', () => {
  const runs = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^\s+(- )?run: /.test(lines[i])) {
      const indent = indentOf(lines[i]);
      const body = [lines[i]];
      for (let j = i + 1; j < lines.length && (lines[j].trim() === '' || indentOf(lines[j]) > indent); j += 1) body.push(lines[j]);
      runs.push(body.join('\n'));
    }
  }
  assert.ok(runs.length >= 4);
  for (const r of runs) assert.doesNotMatch(r, /\$\{\{/, r);
});

test('the release-file check names the real package and fails when the filter matches nothing (pnpm 10 exits 0 on no match)', () => {
  const pkg = JSON.parse(read('apps/mobile/package.json')).name;
  assert.equal(pkg, '@zuz/mobile');
  assert.match(code, new RegExp(`pnpm --filter ${pkg} --fail-if-no-match exec vitest run src/config\\.test\\.ts`));
  assert.doesNotMatch(code, /@kesher\//);
});

test('the workflow says the main check is a mistake guard and points at the environment protections', () => {
  assert.match(workflow, /not a security boundary/);
  assert.match(workflow, /BEFORE the first run/);
});

test('the pinned EAS CLI is an exact version published at least 14 days before the pin was reviewed (27.11.0 is the 2026-11-19 release)', () => {
  assert.match(code, /EAS_CLI_VERSION: 27\.11\.0\n/);
});

test('builds come from main, or a tag that is on main, and a production build refuses a site that still holds a placeholder', () => {
  assert.match(code, /refs\/heads\/main/);
  assert.match(code, /git merge-base --is-ancestor "\$SHA" origin\/main/);
  assert.match(code, /fetch-depth: 0/);
  assert.match(code, /persist-credentials: false/);
  assert.match(code, /if: \$\{\{ env\.PROFILE == 'production' \}\}/);
  assert.match(code, /grep -q PLACEHOLDER apps\/web\/src\/app-ids\.ts/);
});

test('queues the build with a pinned EAS CLI, only for profiles that exist in eas.json, and never submits to a store', () => {
  assert.match(code, /EAS_CLI_VERSION: \d+\.\d+\.\d+\n/);
  assert.match(code, /pnpm dlx "eas-cli@\$\{EAS_CLI_VERSION\}" build --profile "\$PROFILE" --platform "\$PLATFORM" --non-interactive --no-wait/);
  assert.doesNotMatch(code, /eas-cli@latest|eas submit|eas-cli@\^|eas-cli@~| submit /);
  const eas = JSON.parse(read('apps/mobile/eas.json'));
  const options = under('profile:', 6, under('inputs:', 4, under('workflow_dispatch:', 2, under('on:', 0)))).filter((l) => l.trim().startsWith('- ')).map((l) => l.trim().slice(2));
  assert.deepEqual(options.sort(), Object.keys(eas.build).sort());
  const cli = JSON.parse(read('apps/mobile/eas.json')).cli.version;
  const pinned = /EAS_CLI_VERSION: (\d+)\./.exec(code)[1];
  assert.ok(Number(pinned) >= Number(/(\d+)\./.exec(cli)[1]), 'the pinned CLI is older than eas.json asks for');
});

test('actions are pinned the way ci.yml pins them and nothing is fetched from elsewhere', () => {
  const ci = read('.github/workflows/ci.yml');
  const used = [...code.matchAll(/uses: (\S+)/g)].map((m) => m[1]);
  assert.ok(used.length > 0);
  for (const u of used) {
    assert.match(u, /^[\w-]+\/[\w-]+@v\d+$/, u);
    assert.ok(ci.includes(`uses: ${u}`), `ci.yml does not use ${u}`);
  }
  assert.doesNotMatch(code, /curl |wget /);
});

test('the runbook documents the secret, both environments, the tag and every profile', () => {
  const doc = read('docs/setup/mobile-release.md');
  for (const word of ['EXPO_TOKEN', 'mobile-staging', 'mobile-prod', 'mobile-v', 'development', 'preview', 'review', 'production']) assert.ok(doc.includes(word), word);
});

test('the runbook requires both environments WITH protections before the merge, the tag ruleset, and names the blockers', () => {
  const doc = read('docs/setup/mobile-release.md');
  for (const phrase of ['BEFORE this PR is merged', 'Allow administrators to bypass: off', 'required reviewers', 'tag ruleset', 'not a security boundary', 'has no protection at all', 'T-1174', 'T-1175', 'T-1176', 'T-1177', 'T-1178', '`production` build is BLOCKED']) {
    assert.ok(doc.includes(phrase), phrase);
  }
  for (const n of ['T-1174', 'T-1175', 'T-1176', 'T-1177', 'T-1178']) assert.ok(fs.existsSync(path.join(root, `specs/tasks/${n}.md`)), n);
});

test('no Expo token, store key or signing file is written anywhere under apps/mobile or the web ids', () => {
  const files = ['apps/mobile/app.json', 'apps/mobile/eas.json', 'apps/mobile/src/config.ts', 'apps/web/src/app-ids.ts'];
  for (const f of files) {
    const text = read(f);
    assert.doesNotMatch(text, /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bexp[a-z]*_[A-Za-z0-9]{30,}\b|AKIA[0-9A-Z]{16}/, f);
  }
  const mobile = fs.readdirSync(path.join(root, 'apps/mobile'));
  assert.deepEqual(mobile.filter((f) => /\.(p8|p12|jks|keystore|mobileprovision|pem)$|credentials\.json$|google-services|GoogleService-Info/.test(f)), []);
});
