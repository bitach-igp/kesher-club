// T-1384: .github/workflows/preview.yml runs only for pull requests that carry the `preview` label (CI minutes and AWS cost), tears a
// preview down when the label is removed or the pull request closes with the label, never tears down a pull request that never had a
// preview, cancels a superseded deploy but never a teardown, and sandbox-contract.yml runs weekly. The repo has no YAML dependency, so
// the workflow is read as text. Run with `node --test tools/release/*.test.mjs` (the root `pnpm test` does).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const code = (t) => t.split('\n').filter((l) => !l.trimStart().startsWith('#')).join('\n');
const preview = code(read('.github/workflows/preview.yml'));

/** The text of job `id` (two-space layout) up to the next job. */
function job(id) {
  const m = new RegExp(`^ {2}${id}:\\n((?: {4}.*\\n|\\n)*)`, 'm').exec(preview);
  assert.ok(m, `job ${id}`);
  return m[1];
}
const ifOf = (id) => /^ {4}if: (.*)$/m.exec(job(id))?.[1] ?? '';

const HAS_LABEL = "contains(github.event.pull_request.labels.*.name, 'preview')";

test('preview.yml listens to labeled and unlabeled as well as the old types', () => {
  assert.match(preview, /^ {2}pull_request:\n {4}types: \[opened, synchronize, reopened, closed, labeled, unlabeled\]$/m);
  assert.doesNotMatch(preview, /pull_request_target|workflow_run|workflow_dispatch/);
});

test('deploy runs only with the preview label, never on closed or unlabeled, and a labeled event only for the preview label', () => {
  const cond = ifOf('deploy');
  assert.ok(cond.includes(HAS_LABEL), 'deploy requires the label on the pull request');
  assert.match(cond, /github\.event\.action != 'closed'/);
  assert.match(cond, /github\.event\.action != 'unlabeled'/);
  assert.match(cond, /github\.event\.action != 'labeled' \|\| github\.event\.label\.name == 'preview'/);
  assert.match(cond, /head\.repo\.full_name == github\.repository/);
  assert.match(cond, /vars\.AWS_CI_ROLE_ARN != ''/);
});

test('contract and zap hang off deploy, so they run only when a preview was deployed', () => {
  assert.match(job('contract'), /^ {4}needs: deploy$/m);
  assert.match(job('zap'), /^ {4}needs: \[deploy, contract\]$/m);
  assert.doesNotMatch(job('contract') + job('zap'), /^ {4}if:/m);
});

test('destroy runs on closed (label or not) and on removal of the preview label, behind the same guards', () => {
  const cond = ifOf('destroy');
  assert.match(cond, /github\.event\.action == 'closed'/);
  assert.match(cond, /github\.event\.action == 'unlabeled' && github\.event\.label\.name == 'preview'/);
  assert.doesNotMatch(cond, /labels\.\*\.name/, 'closed is not gated on the label: a removed label must not leak a preview');
  assert.match(cond, /head\.repo\.full_name == github\.repository/);
  assert.match(cond, /vars\.AWS_CI_ROLE_ARN != ''/);
  assert.doesNotMatch(cond, /\|\| true|always\(\)/);
});

test('destroy first checks that a per-PR state object exists; every terraform and comment step waits for it', () => {
  const d = job('destroy');
  const steps = d.split(/^ {6}- /m).slice(1);
  const check = steps.find((x) => /id: state\b/.test(x));
  assert.ok(check, 'a step with id: state');
  assert.match(check, /aws s3api head-object --bucket "\$bucket" --key "preview\/pr-\$\{PR_NUMBER\}\.tfstate"/);
  assert.match(check, /exists=false/);
  assert.match(check, /exists=true/);
  // only "not found" means no state; any other error (permissions) fails the job rather than skipping a needed destroy
  assert.match(check, /Not Found|404|NoSuchKey/);
  assert.match(check, /exit 1/);
  // the check comes after the credentials, before init
  assert.ok(d.indexOf('id: state') > d.indexOf('configure-aws-credentials'));
  assert.ok(d.indexOf('id: state') < d.indexOf('terraform init'));
  for (const marker of ['hashicorp/setup-terraform', 'terraform init', 'terraform destroy', 'aws s3 rm', 'github-script']) {
    const step = steps.find((x) => x.includes(marker));
    assert.ok(step, marker);
    assert.match(step, /if: steps\.state\.outputs\.exists == 'true'/, `${marker} runs only when state exists`);
  }
});

test('teardown keeps its guarantees: per-PR state key, the same role, a bounded lock wait, no failure swallowed', () => {
  const d = job('destroy');
  assert.match(d, /key=preview\/pr-\$\{PR_NUMBER\}\.tfstate/);
  assert.match(d, /role-to-assume: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}/);
  assert.match(d, /terraform destroy -auto-approve -lock-timeout=10m/);
  assert.match(preview, /terraform apply -auto-approve -lock-timeout=10m/);
  assert.doesNotMatch(d, /continue-on-error|\|\| true/);
});

test('concurrency: one group per PR and kind; nothing in flight is ever cancelled', () => {
  const m = /^concurrency:\n {2}group: (.*)\n {2}cancel-in-progress: (.*)$/m.exec(preview);
  assert.ok(m, 'workflow-level concurrency');
  const [, group, cancel] = m;
  assert.match(group, /^preview-\$\{\{ github\.event\.pull_request\.number \}\}-/);
  assert.match(group, /'teardown'/);
  assert.match(group, /'deploy'/);
  // events that do nothing (another label) get a group of their own, so they cannot replace a pending deploy
  assert.match(group, /format\('ignore-\{0\}', github\.run_id\)/);
  // a running apply or destroy is never cancelled (a stuck state lock, a half-applied stack); at most one run waits per group
  assert.equal(cancel, 'false');
});

test('the preview comment tells how to get a preview', () => {
  assert.match(read('.github/workflows/preview.yml'), /add the `preview` label|`preview` label/);
});

test('sandbox-contract.yml runs weekly (Monday 03:17 UTC) and by hand, no longer nightly', () => {
  const wf = code(read('.github/workflows/sandbox-contract.yml'));
  assert.match(wf, /^ {4}- cron: "17 3 \* \* 1"$/m);
  assert.doesNotMatch(wf, /cron: "17 3 \* \* \*"/);
  assert.match(wf, /^ {2}workflow_dispatch:$/m);
});
