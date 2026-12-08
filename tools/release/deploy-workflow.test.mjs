// Tests for .github/workflows/deploy.yml and tools/release/deploy/*.sh (T-0050). Run with `node --test tools/release/*.test.mjs` (the root `pnpm test` does).
// The repo has no YAML dependency, so the workflow is read with a small indentation parser that understands exactly the layout the file uses.
// The decisions live in small scripts that the workflow calls; those are run for real, with bash and jq and a stub `aws` first on the PATH
// (skipped where bash or jq is missing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const text = fs.readFileSync(path.join(root, '.github/workflows/deploy.yml'), 'utf8');
const lines = text.split('\n');

const indentOf = (l) => l.length - l.trimStart().length;

/** The lines of a top-level or job-level block: everything after `header` that is indented deeper than it. */
function block(from, header, headerIndent) {
  const start = from.findIndex((l, i) => l === `${' '.repeat(headerIndent)}${header}` && i >= 0);
  assert.notEqual(start, -1, `missing ${header}`);
  const out = [];
  for (let i = start + 1; i < from.length; i += 1) {
    const l = from[i];
    if (l.trim() !== '' && !l.trimStart().startsWith('#') && indentOf(l) <= headerIndent) break;
    out.push(l);
  }
  return out;
}

function parseJobs() {
  const body = block(lines, 'jobs:', 0);
  const jobs = {};
  let current;
  for (const l of body) {
    const m = /^ {2}([a-z][a-z0-9_-]*):\s*$/.exec(l);
    if (m) {
      current = { id: m[1], lines: [] };
      jobs[m[1]] = current;
    } else if (current) current.lines.push(l);
  }
  for (const job of Object.values(jobs)) {
    const stepLines = block(job.lines, 'steps:', 4);
    job.steps = [];
    for (const l of stepLines) {
      if (/^ {6}- /.test(l)) job.steps.push({ lines: [l.replace(/^ {6}- /, '        ')] });
      else if (job.steps.length > 0) job.steps[job.steps.length - 1].lines.push(l);
    }
    for (const step of job.steps) {
      const props = {};
      for (let i = 0; i < step.lines.length; i += 1) {
        const m = /^ {8}([a-z-]+):\s?(.*)$/.exec(step.lines[i]);
        if (!m) continue;
        const [, key, rest] = m;
        if (rest === '|' || rest === '>') {
          const buf = [];
          for (let j = i + 1; j < step.lines.length; j += 1) {
            const l = step.lines[j];
            if (l.trim() !== '' && indentOf(l) <= 8) break;
            buf.push(l.slice(10));
          }
          props[key] = buf.join('\n').trimEnd();
        } else props[key] = rest.trim();
      }
      step.props = props;
      step.name = props['name'] ?? props['uses'] ?? '(unnamed)';
      step.text = step.lines.join('\n');
    }
  }
  return jobs;
}

const jobs = parseJobs();
const deploy = jobs['deploy'];
const verify = jobs['verify'];
const stepIndex = (job, re) => {
  const i = job.steps.findIndex((s) => re.test(s.name));
  assert.notEqual(i, -1, `no step matching ${re}`);
  return i;
};
const runSteps = (job) => job.steps.filter((s) => s.props['run'] !== undefined);
const commandCount = (run) => run.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('#')).length;

const scriptDir = path.join(root, 'tools/release/deploy');
const scripts = fs.readdirSync(scriptDir).filter((f) => f.endsWith('.sh'));

// ---- structure of the workflow -------------------------------------------------------------------------------------------

test('the workflow has the two jobs and runs deploy behind verify', () => {
  assert.deepEqual(Object.keys(jobs), ['verify', 'deploy']);
  assert.match(deploy.lines.join('\n'), /^ {4}needs: verify$/m);
});

test('workflow_dispatch takes a staging|prod choice and a string image_tag', () => {
  const on = block(lines, 'on:', 0).join('\n');
  assert.match(on, /^ {2}workflow_dispatch:$/m);
  const env = /^ {6}environment:\n((?: {8}.*\n)+)/m.exec(on);
  assert.ok(env, 'environment input');
  assert.match(env[1], /type: choice/);
  assert.match(env[1], /required: true/);
  assert.match(env[1], /- staging\n\s+- prod/);
  const tag = /^ {6}image_tag:\n((?: {8}.*\n)+)/m.exec(on);
  assert.ok(tag, 'image_tag input');
  assert.match(tag[1], /type: string/);
  assert.match(tag[1], /required: true/);
});

test('image_tag is validated against ^sha-[0-9a-f]{12}$ in both jobs, before any AWS call', () => {
  for (const job of [verify, deploy]) {
    const i = job.steps.findIndex((s) => (s.props['run'] ?? '').includes('^sha-[0-9a-f]{12}$'));
    assert.notEqual(i, -1, `${job.id} validates the tag`);
    const aws = job.steps.findIndex((s) => (s.props['uses'] ?? '').startsWith('aws-actions/configure-aws-credentials'));
    assert.ok(i < aws, `${job.id} validates before it assumes a role`);
  }
});

test('one concurrency group per environment, never cancelling a running deploy', () => {
  const c = block(lines, 'concurrency:', 0).join('\n');
  assert.match(c, /group: deploy-\$\{\{ inputs\.environment \}\}/);
  assert.match(c, /cancel-in-progress: false/);
});

test('permissions are least privilege: contents read and id-token write only', () => {
  const p = block(lines, 'permissions:', 0).map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  assert.deepEqual(p.sort(), ['contents: read', 'id-token: write']);
  assert.ok(!/^ {4}permissions:/m.test(text), 'no job widens the permissions');
});

test('the deploy job runs on the GitHub environment named by the input', () => {
  assert.match(deploy.lines.join('\n'), /^ {4}environment: \$\{\{ inputs\.environment \}\}$/m);
});

test('credentials come from OIDC; every aws call names a deploy-role profile', () => {
  assert.doesNotMatch(text, /aws-access-key-id|aws-secret-access-key|secrets\.AWS_/i);
  // T-0070: the deploy job's role is chosen by environment (see the prod-trust tests below); verify keeps the non-prod role.
  assert.match(deploy.lines.join('\n'), /role-to-assume: \$\{\{ env\.DEPLOY_CI_ROLE \}\}/);
  assert.match(verify.lines.join('\n'), /role-to-assume: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}/);
  const sources = [
    ...[verify, deploy].flatMap((j) => runSteps(j).map((s) => [s.name, s.props['run']])),
    ...scripts.map((f) => [f, fs.readFileSync(path.join(scriptDir, f), 'utf8')]),
  ];
  for (const [name, src] of sources) {
    for (const l of src.split('\n')) {
      const t = l.trim();
      if (t.startsWith('#') || t.startsWith('echo') || !/\baws (ssm|ecs|logs|sts)\b/.test(t)) continue;
      // T-0088: the one exception, verify's read of the release record in club-shared as the non-prod CI role itself.
      if (name === 'Read the release record and check every digest is in ECR' && /aws ssm get-parameter --name "\$name"/.test(t)) continue;
      // T-0090: the staging record writes go through zuz-deploy-record ("$RECORD_PROFILE", `record` on staging).
      assert.match(t, /--profile (deploy|staging|"\$profile"|"\$RECORD_PROFILE")/, `${name}: ${t}`);
    }
  }
  const profiles = fs.readFileSync(path.join(scriptDir, 'configure-profiles.sh'), 'utf8');
  assert.match(profiles, /role\/zuz-deploy/);
  assert.match(profiles, /credential_source = Environment/);
});

test('both environments need the pager secret (https://), checked before anything changes', () => {
  const check = deploy.steps[stepIndex(deploy, /Check the inputs, the variables and the secrets/)];
  assert.match(check.props['run'], /\[\[ "\$PAGER" != https:\/\/\* \]\]/);
  assert.doesNotMatch(check.props['run'], /ENVIRONMENT" = "prod" \] && \[ -z "\$PAGER"/);
  assert.ok(stepIndex(deploy, /Check the inputs, the variables and the secrets/) < stepIndex(deploy, /Plan the migrate task definition only/));
  assert.match(deploy.lines.join('\n'), /TF_VAR_pager_endpoint: \$\{\{ secrets\.PAGER_ENDPOINT \}\}/);
});

test('terraform plans go to the job summary and the saved plan is what is applied', () => {
  const plan = deploy.steps[stepIndex(deploy, /Plan the whole root/)].props['run'];
  assert.match(plan, /-out=deploy\.tfplan/);
  assert.match(plan, /GITHUB_STEP_SUMMARY/);
  assert.match(plan, /-var "image_tag=\$\{TAG\}"/);
  const apply = deploy.steps[stepIndex(deploy, /Apply the saved plan/)];
  assert.match(apply.props['run'], /terraform apply .*deploy\.tfplan$/);
  assert.doesNotMatch(apply.props['run'], /auto-approve/);
  assert.equal(apply.props['id'], 'apply_all');
});

test('the migrate task runs and must exit 0 BEFORE anything that can roll a service', () => {
  const idx = {
    previous: stepIndex(deploy, /previously deployed tag/),
    mark: stepIndex(deploy, /Mark the deploy in progress/),
    planMigrate: stepIndex(deploy, /Plan the migrate task definition only/),
    applyMigrate: stepIndex(deploy, /Apply the migrate task definition/),
    runMigrate: stepIndex(deploy, /Run the migrate task and wait for exit 0/),
    planAll: stepIndex(deploy, /Plan the whole root/),
    applyAll: stepIndex(deploy, /Apply the saved plan/),
    wait: stepIndex(deploy, /Wait for every ECS service/),
    smoke: stepIndex(deploy, /Smoke suite/),
    record: stepIndex(deploy, /Record the deployed tag in SSM/),
  };
  const order = Object.values(idx);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'steps appear in the designed order');
  for (const s of deploy.steps.slice(0, idx.runMigrate + 1)) {
    const run = s.props['run'] ?? '';
    if (/terraform (plan|apply)/.test(run)) {
      // T-0090: the guarded-set check plans the whole root to guard.tfplan, which nothing applies (asserted below).
      const guard = /terraform plan [^\n]*-out=guard\.tfplan/.test(run) && !/terraform apply/.test(run);
      const ok = guard || /-target=module\.migrate\b/.test(run) || /terraform apply [^\n]*migrate\.tfplan/.test(run);
      assert.ok(ok, `${s.name} touches terraform before the migrate task ran, and not as the migrate-only plan`);
    }
  }
  const plan = deploy.steps[idx.planMigrate].props['run'];
  assert.match(plan, /-out=migrate\.tfplan/);
  assert.match(plan, /check-plan\.sh" migrate-plan\.json module\.migrate\./);
  assert.match(deploy.steps[idx.runMigrate].props['run'], /run-migrate\.sh/);
  assert.match(deploy.steps[idx.wait].props['run'], /check-services\.sh/);
});

test('the account check, the previous-tag read and the in-progress mark come before the first change', () => {
  const account = stepIndex(deploy, /same account/);
  assert.ok(account < stepIndex(deploy, /previously deployed tag/));
  assert.ok(stepIndex(deploy, /Write the Terraform variables/) < account);
  const mark = deploy.steps[stepIndex(deploy, /Mark the deploy in progress/)].props['run'];
  assert.match(mark, /aws ssm put-parameter .*\/zuz\/\$\{ENVIRONMENT\}\/deploy-in-progress.* --overwrite/);
  // T-0090: the mark is set after `terraform init` and the guarded-set check (neither changes anything), so a deploy the check refuses
  // leaves no marker behind; it is still set before the first plan that is applied.
  const at = stepIndex(deploy, /Mark the deploy in progress/);
  assert.ok(stepIndex(deploy, /Terraform init/) < at);
  assert.ok(stepIndex(deploy, /Refuse a deploy that would change the guarded set/) < at);
  assert.ok(at < stepIndex(deploy, /Plan the migrate task definition only/));
});

test('the smoke suite runs the documented non-strict command; a failure names the previous tag, or says there is none', () => {
  const s = deploy.steps[stepIndex(deploy, /Smoke suite/)];
  const run = s.props['run'];
  assert.match(run, /tools\/smoke\/index\.mjs/);
  assert.doesNotMatch(run, /--strict/);
  for (const flag of ['--base-url', '--jit-url', '--admin-url', '--web-url', '--expected-tag']) assert.ok(run.includes(flag), flag);
  assert.doesNotMatch(run, /--console-url|--openapi-url/);
  // T-1174: after the per-market loop, the public API host (hosts.api) is smoked once, API only, before the failure message.
  assert.match(run, /apihost="\$\(field '\.api'\)"/);
  assert.match(run, /--base-url "https:\/\/\$\{apihost\}" --expected-tag "\$TAG"/);
  assert.ok(run.indexOf('done') < run.indexOf('apihost=') && run.indexOf('apihost=') < run.indexOf('The smoke suite failed'));
  assert.match(s.text, /PREVIOUS: \$\{\{ steps\.previous\.outputs\.value \}\}/);
  assert.match(run, /sha-\*\) hint=.*image_tag=\$\{PREVIOUS\}/);
  assert.match(run, /nothing to roll back to/);
  assert.doesNotMatch(run, /image_tag=none/);
});

test('the tag and time are recorded last, then the in-progress mark is cleared', () => {
  const rec = deploy.steps[stepIndex(deploy, /Record the deployed tag in SSM/)];
  const run = rec.props['run'];
  assert.match(run, /aws ssm put-parameter .*\/zuz\/\$\{ENVIRONMENT\}\/deployed-image-tag.* --overwrite/);
  assert.match(run, /\/zuz\/\$\{ENVIRONMENT\}\/deployed-at/);
  assert.ok(run.indexOf('deployed-image-tag') < run.indexOf('delete-parameter') && run.includes('deploy-in-progress'));
  assert.ok(!rec.props['if'], 'no if: it runs only when every earlier step passed');
  assert.equal(deploy.steps.indexOf(rec), stepIndex(deploy, /Smoke suite/) + 1);
});

test('the prod gate runs after the reviewers approved and before anything changes (it needs prod\'s own role, so not in verify)', () => {
  assert.equal(verify.steps.findIndex((s) => /Prod gate/.test(s.name)), -1, 'verify has no prod gate: its role cannot reach prod');
  const again = stepIndex(deploy, /Prod gate/);
  assert.equal(deploy.steps[again].props['if'], "${{ inputs.environment == 'prod' }}");
  assert.match(deploy.steps[again].props['run'], /prod-gate\.sh/);
  assert.ok(stepIndex(deploy, /Configure the deploy-role profiles/) < again);
  assert.ok(again < stepIndex(deploy, /Mark the deploy in progress/));
  assert.ok(again < stepIndex(deploy, /Terraform init/));
});

// ---- prod is reachable only from the prod environment job (T-0070) -----------------------------------------------------------

const wf = (name) => fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8');
const tf = (rel) => fs.readFileSync(path.join(root, 'infra/terraform', rel), 'utf8');

test('T-0070: only a job on the GitHub environment gets prod\'s CI role; verify and every other workflow hold the non-prod role', () => {
  const expr = /DEPLOY_CI_ROLE: \$\{\{ inputs\.environment == 'prod' && vars\.AWS_CI_ROLE_PROD_ARN \|\| vars\.AWS_CI_ROLE_ARN \}\}/;
  // T-0090: deploy.yml's staging job runs as zuz-github-staging-deploy; deploy-web.yml keeps the non-prod role (T-0076 decision (f)).
  assert.match(deploy.lines.join('\n'), /DEPLOY_CI_ROLE: \$\{\{ inputs\.environment == 'prod' && vars\.AWS_CI_ROLE_PROD_ARN \|\| vars\.AWS_STAGING_DEPLOY_ROLE_ARN \}\}/);
  assert.match(wf('deploy-web.yml'), expr);
  // The jobs that assume the prod role run on the environment named by the input, so the OIDC subject is environment:prod for prod.
  assert.match(deploy.lines.join('\n'), /^ {4}environment: \$\{\{ inputs\.environment \}\}$/m);
  assert.match(wf('deploy-web.yml'), /^ {4}environment: \$\{\{ inputs\.environment \}\}$/m);
  // No other job or workflow names the prod role: pull_request (preview), main (release) and verify get the non-prod role only.
  assert.doesNotMatch(verify.lines.join('\n'), /AWS_CI_ROLE_PROD_ARN|DEPLOY_CI_ROLE|--profile deploy|PROD_ACCOUNT_ID.*profile/);
  for (const name of ['preview.yml', 'release.yml', 'ci.yml']) {
    assert.doesNotMatch(wf(name), /AWS_CI_ROLE_PROD_ARN/, name);
  }
  const preview = wf('preview.yml');
  assert.match(preview, /^ {2}pull_request:$/m);
  assert.doesNotMatch(preview, /environment:\s*prod|AWS_PROD_ACCOUNT_ID/);
  assert.match(preview, /role-to-assume: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}/);
  assert.doesNotMatch(wf('release.yml'), /^\s+environment:\s*prod/m);
  // The deploy job refuses a prod run whose prod role variable is empty or equal to the non-prod role (the expression would fall back to it).
  const check = deploy.steps[stepIndex(deploy, /Check the inputs, the variables and the secrets/)];
  assert.match(check.props['run'], /CI_ROLE_PROD" = "\$CI_ROLE"/);
});

test('T-0070, T-0076: prod\'s deploy role trusts the prod CI role alone; staging trusts the non-prod, prod and staging-deploy roles', () => {
  const trust = (hcl) => /data "aws_iam_policy_document" "deploy_trust" \{[\s\S]*?identifiers = (\[[^\]]*\])/.exec(hcl)?.[1];
  assert.equal(trust(tf('envs/prod/main.tf')), '[local.ci_prod_role_arn]');
  assert.equal(trust(tf('envs/staging/main.tf')), '[local.ci_role_arn, local.ci_prod_role_arn, local.staging_deploy_ci_role_arn]');
  assert.doesNotMatch(tf('envs/prod/main.tf'), /ci_role_arn\b/);
  assert.match(tf('envs/prod/main.tf'), /ci_prod_role_arn = "arn:aws:iam::\$\{var\.shared_account_id\}:role\/zuz-github-ci-prod"/);
  const shared = tf('envs/shared/main.tf');
  assert.match(shared, /assumable_role_arns\s+= \[local\.deploy_role_arns\["staging"\]\]/);
  assert.match(shared, /prod_deploy_role_arn\s+= local\.deploy_role_arns\["prod"\]/);
  // T-0074, T-0078: the prod CI role trusts no GitHub OIDC subject at all, whatever the repository's subject template: one Allow for
  // one AWS principal, the account root before the cut-over (overridden by a Deny of every principal) and the prod pipeline's deploy
  // build role after it. tests/oidc.tftest.hcl checks both shapes.
  const mod = tf('modules/oidc/main.tf');
  const prodTrust = /data "aws_iam_policy_document" "trust_prod" \{([\s\S]*?)\n\}/.exec(mod)?.[1] ?? '';
  assert.equal((prodTrust.match(/effect\s+= "Allow"/g) ?? []).length, 1);
  assert.match(prodTrust, /effect\s+= "Deny"/);
  assert.match(prodTrust, /identifiers = \[local\.prod_trusted_principal\]/);
  assert.match(mod, /prod_trusted_principal = var\.prod_pipeline_cutover \? var\.prod_pipeline_deploy_role_arn : local\.account_root_arn/);
  assert.match(mod, /account_root_arn\s+= "arn:\$\{data\.aws_partition\.current\.partition\}:iam::\$\{data\.aws_caller_identity\.current\.account_id\}:root"/);
  assert.doesNotMatch(prodTrust, /Federated|githubusercontent|condition/);
});

test('T-0076: deploy.yml is started by workflow_dispatch alone: no workflow_call, no pull_request_target', () => {
  // zuz-github-staging-deploy trusts deploy.yml on environment:staging from main. A workflow_call trigger would let another workflow
  // run this file's jobs under that subject (job_workflow_ref names the called file); pull_request_target runs it with a pull
  // request's event and the base branch's ref. Neither may appear, in the trigger block or anywhere else outside comments.
  const text = wf('deploy.yml');
  const code = text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
  assert.doesNotMatch(code, /\bworkflow_call\b/);
  assert.doesNotMatch(code, /\bpull_request_target\b/);
  const on = /^on:[ \t]*\n((?:[ \t]+.*\n|[ \t]*\n)*)/m.exec(code);
  assert.ok(on, 'deploy.yml has a block-style `on:` section');
  const triggers = [...on[1].matchAll(/^ {2}([A-Za-z_]+):/gm)].map((m) => m[1]);
  assert.deepEqual(triggers, ['workflow_dispatch']);
});

test('a failed deploy says how to roll back only when the services were applied', () => {
  const roll = deploy.steps[stepIndex(deploy, /Say how to roll back/)];
  assert.match(roll.props['if'], /failure\(\) && steps\.apply_all\.outcome != 'skipped'/);
  assert.match(roll.props['run'], /nothing to roll back to/);
  assert.doesNotMatch(roll.props['run'], /image_tag `none`/);
  const none = deploy.steps[stepIndex(deploy, /Say nothing rolled/)];
  assert.match(none.props['if'], /failure\(\) && steps\.apply_all\.outcome == 'skipped'/);
});

test('every multi-command run step and every script sets pipefail', () => {
  for (const job of [verify, deploy]) {
    for (const s of runSteps(job)) {
      if (commandCount(s.props['run']) > 1) assert.match(s.props['run'], /^set -euo pipefail$/m, `${job.id}: ${s.name}`);
      if (/\|\s*tee\b/.test(s.props['run'])) assert.match(s.props['run'], /set -euo pipefail/, s.name);
    }
  }
  for (const f of scripts) {
    if (f === 'lib.sh') continue;
    assert.match(fs.readFileSync(path.join(scriptDir, f), 'utf8'), /^set -euo pipefail$/m, f);
  }
});

test('no expression is interpolated into a run script: inputs reach scripts only through env', () => {
  for (const job of [verify, deploy]) {
    for (const s of runSteps(job)) {
      assert.doesNotMatch(s.props['run'], /\$\{\{/, `${job.id}: ${s.name} interpolates an expression into its script`);
    }
  }
  assert.doesNotMatch(runSteps(deploy).map((s) => s.props['run']).join('\n'), /inputs\./);
  assert.match(deploy.lines.join('\n'), /^ {6}TAG: \$\{\{ inputs\.image_tag \}\}$/m);
  assert.match(deploy.lines.join('\n'), /^ {6}ENVIRONMENT: \$\{\{ inputs\.environment \}\}$/m);
});

test('actions are pinned to the major versions release.yml and preview.yml use', () => {
  const uses = [...text.matchAll(/uses: ([\w./-]+)@(\S+)/g)].map((m) => `${m[1]}@${m[2]}`).sort();
  assert.deepEqual([...new Set(uses)], ['actions/checkout@v4', 'actions/setup-node@v4', 'aws-actions/configure-aws-credentials@v4', 'hashicorp/setup-terraform@v3']);
});

test('both Terraform roots export the service names the workflow waits on', () => {
  for (const env of ['staging', 'prod']) {
    const tf = fs.readFileSync(path.join(root, 'infra/terraform/envs', env, 'main.tf'), 'utf8');
    assert.match(tf, /output "ecs_service_names"/, env);
    assert.doesNotMatch(tf, /no workflow does/, env);
  }
});

test('the docs describe the real flow and the IAM limit', () => {
  const release = fs.readFileSync(path.join(root, 'docs/setup/release.md'), 'utf8');
  assert.doesNotMatch(release, /a card of its own/);
  assert.match(release, /deploy\.yml/);
  const deployDoc = fs.readFileSync(path.join(root, 'docs/setup/deploy.md'), 'utf8');
  for (const needle of ['deploy.yml', 'required reviewers', 'AWS_PROD_ACCOUNT_ID', 'TERRAFORM_VARS', 'PAGER_ENDPOINT', '/zuz/<env>/deployed-image-tag', 'deploy-in-progress', 'roll back', 'T-0070', 'AWS_STAGING_DEPLOY_ROLE_ARN', 'zuz-deploy-record']) assert.ok(deployDoc.includes(needle), needle);
  assert.doesNotMatch(deployDoc, /No IAM change was needed/);
});

// ---- the scripts, run for real with a stub `aws` --------------------------------------------------------------------------

const haveTools = ['bash', 'jq'].every((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0) && process.platform !== 'win32';
const maybe = haveTools ? test : test.skip;

/** A scratch directory with a stub `aws` first on the PATH. `body` is bash; $STUB is the directory, every call is appended to $STUB/calls. */
function sandbox(body) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'deploy-wf-'));
  fs.writeFileSync(path.join(dir, 'aws'), `#!/usr/bin/env bash\nSTUB="${dir}"\necho "$*" >> "$STUB/calls"\n${body}\n`, { mode: 0o755 });
  return {
    dir,
    write: (name, content) => fs.writeFileSync(path.join(dir, name), content),
    calls: () => (fs.existsSync(path.join(dir, 'calls')) ? fs.readFileSync(path.join(dir, 'calls'), 'utf8') : ''),
    env: (extra = {}) => ({ PATH: `${dir}${path.delimiter}${process.env['PATH']}`, HOME: dir, ...extra }),
    run(script, args, extra = {}) {
      return spawnSync('bash', [path.join(scriptDir, script), ...args], { env: this.env(extra), encoding: 'utf8', timeout: 30000 });
    },
    done: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}
const withSandbox = (body, fn) => {
  const sb = sandbox(body);
  try {
    return fn(sb);
  } finally {
    sb.done();
  }
};
const TAG = 'sha-0123456789ab';
const OTHER = 'sha-fedcba987654';
// T-0088: the release record's digests, keyed by repository.
const APPS = ['admin', 'api', 'console', 'migrate', 'worker'];
const hex = (c) => `sha256:${c.repeat(64)}`;
const DIG = { admin: hex('c'), api: hex('a'), console: hex('d'), migrate: hex('e'), worker: hex('b') };
const DIGESTS = JSON.stringify(DIG);
const RECORD = (over = {}) => JSON.stringify({ commit: '0123456789ab'.padEnd(40, '0'), images: DIG, tag: TAG, ...over });
const REG = '111111111111.dkr.ecr.us-east-1.amazonaws.com';

maybe('the input check refuses a bad tag, a ref that is not main and an unknown environment', () => {
  const step = verify.steps[stepIndex(verify, /Check the inputs/)];
  const base = { GITHUB_REF: 'refs/heads/main', TAG, ENVIRONMENT: 'staging', CI_ROLE: 'arn:aws:iam::111111111111:role/x', REGISTRY_ID: '111111111111', STAGING_ACCOUNT: '222222222222', PROD_ACCOUNT: '' };
  const run = (extra) => spawnSync('bash', ['-e', '-c', step.props['run']], { env: { PATH: process.env['PATH'], ...base, ...extra }, encoding: 'utf8' }).status;
  assert.equal(run({}), 0);
  assert.equal(run({ TAG: 'sha-0123456789a' }), 1);
  assert.equal(run({ TAG: 'sha-0123456789ab; echo hi' }), 1);
  assert.equal(run({ TAG: '$(touch pwned)' }), 1);
  assert.equal(run({ TAG: 'sha-0123456789AB' }), 1);
  assert.equal(run({ GITHUB_REF: 'refs/heads/feature' }), 1);
  assert.equal(run({ ENVIRONMENT: 'dev' }), 1);
  assert.equal(run({ REGISTRY_ID: '' }), 1);
  assert.equal(run({ ENVIRONMENT: 'prod' }), 1, 'prod without AWS_PROD_ACCOUNT_ID');
  assert.equal(run({ ENVIRONMENT: 'prod', PROD_ACCOUNT: '333333333333' }), 0);
});

// -- check-plan.sh: the migrate-only plan must not change anything else --
const planOf = (...changes) => JSON.stringify({ resource_changes: changes.map(([address, actions]) => ({ address, change: { actions } })) });

maybe('check-plan: a change outside module.migrate fails; no-op and read do not', () => {
  withSandbox('', (sb) => {
    const check = (plan) => {
      sb.write('plan.json', plan);
      return sb.run('check-plan.sh', [path.join(sb.dir, 'plan.json'), 'module.migrate.']);
    };
    assert.equal(check(planOf(['module.migrate.aws_ecs_task_definition.this', ['update']], ['module.migrate.aws_ecs_task_definition.this', ['create']])).status, 0);
    assert.equal(check(planOf(['module.migrate.aws_ecs_task_definition.this', ['delete', 'create']])).status, 0);
    assert.equal(check(planOf(['module.api["il"].aws_ecs_service.this', ['no-op']], ['data.aws_partition.current', ['read']], ['module.migrate.x', ['update']])).status, 0);
    assert.equal(check(JSON.stringify({})).status, 0, 'a plan with no changes');
    const upd = check(planOf(['module.migrate.x', ['update']], ['module.api["il"].aws_ecs_service.this', ['update']]));
    assert.equal(upd.status, 1);
    assert.match(upd.stdout, /module\.api\["il"\]\.aws_ecs_service\.this/);
    assert.equal(check(planOf(['module.rds.aws_db_instance.this', ['delete', 'create']])).status, 1);
    assert.equal(check(planOf(['module.migrator.x', ['create']])).status, 1, 'a module that only shares the prefix text');
    assert.equal(check(planOf(['aws_ecs_cluster.this', ['delete']])).status, 1);
  });
});

// -- prod-gate.sh --
// The stub answers `aws ssm get-parameter[-history] --name N` from files named "<sub>__<name with / as _>"; a file holding NOTFOUND or DENIED
// answers with that error, a missing file is ParameterNotFound.
const SSM_STUB = `
sub="$2"; name=""
while [ $# -gt 0 ]; do if [ "$1" = "--name" ]; then name="$2"; fi; shift; done
f="$STUB/$sub$(printf '%s' "$name" | tr '/' '_')"
if [ ! -f "$f" ]; then echo "An error occurred (ParameterNotFound) when calling the operation" >&2; exit 254; fi
c="$(cat "$f")"
if [ "$c" = "DENIED" ]; then echo "An error occurred (AccessDeniedException) when calling the operation: not allowed" >&2; exit 254; fi
printf '%s\\n' "$c"
`;
const HOUR = 3600 * 1000;
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString().replace('Z', '+00:00');
const param = (value, modified) => JSON.stringify({ Parameter: { Value: value, LastModifiedDate: modified } });
const hist = (...values) => JSON.stringify({ Parameters: values.map((Value) => ({ Value })) });
const STAGING_TAG = 'get-parameter_zuz_staging_deployed-image-tag';
const STAGING_MARKER = 'get-parameter_zuz_staging_deploy-in-progress';
const PROD_HISTORY = 'get-parameter-history_zuz_prod_deployed-image-tag';

maybe('prod gate: staging must have run the tag, alone, for an hour', () => {
  const gate = (files) =>
    withSandbox(SSM_STUB, (sb) => {
      for (const [k, v] of Object.entries(files)) sb.write(k, v);
      return sb.run('prod-gate.sh', [], { TAG });
    });

  assert.equal(gate({ [STAGING_TAG]: param(TAG, iso(2 * HOUR)) }).status, 0, 'two hours passes');
  assert.equal(gate({ [STAGING_TAG]: param(TAG, iso(HOUR + 2000)) }).status, 0, 'just over an hour passes');
  const young = gate({ [STAGING_TAG]: param(TAG, iso(30 * 60 * 1000)) });
  assert.equal(young.status, 1, 'half an hour fails');
  assert.match(young.stdout, /needs 3600/);
  // the CLI's epoch form of a timestamp
  const epoch = (msAgo) => String((Date.now() - msAgo) / 1000);
  assert.equal(gate({ [STAGING_TAG]: param(TAG, epoch(2 * HOUR)) }).status, 0, 'epoch timestamp, old');
  assert.equal(gate({ [STAGING_TAG]: param(TAG, epoch(60 * 1000)) }).status, 1, 'epoch timestamp, young');

  const other = gate({ [STAGING_TAG]: param(OTHER, iso(5 * HOUR)) });
  assert.equal(other.status, 1, 'staging on another tag fails');
  assert.match(other.stdout, new RegExp(`Staging runs ${OTHER}, not ${TAG}`));
  const none = gate({});
  assert.equal(none.status, 1, 'no staging record fails');
  assert.match(none.stdout, /no deployed-image-tag record/);
});

maybe('prod gate: an unfinished staging deploy blocks the tag, however old its earlier record', () => {
  const files = { [STAGING_TAG]: param(TAG, iso(9 * HOUR)), [STAGING_MARKER]: param(OTHER, iso(10 * 60 * 1000)) };
  const r = withSandbox(SSM_STUB, (sb) => {
    for (const [k, v] of Object.entries(files)) sb.write(k, v);
    return sb.run('prod-gate.sh', [], { TAG });
  });
  assert.equal(r.status, 1);
  assert.match(r.stdout, new RegExp(`deploy of ${OTHER} to staging started and has not finished`));
});

maybe('prod gate: a read that fails for any reason but ParameterNotFound fails the gate', () => {
  const good = { [STAGING_TAG]: param(TAG, iso(5 * HOUR)) };
  const run = (files) =>
    withSandbox(SSM_STUB, (sb) => {
      for (const [k, v] of Object.entries(files)) sb.write(k, v);
      return sb.run('prod-gate.sh', [], { TAG });
    });
  assert.equal(run({ ...good }).status, 0);
  assert.equal(run({ ...good, [STAGING_TAG]: 'DENIED' }).status, 1, 'staging record AccessDenied');
  assert.equal(run({ ...good, [STAGING_MARKER]: 'DENIED' }).status, 1, 'staging marker AccessDenied');
  assert.equal(run({ ...good, [PROD_HISTORY]: 'DENIED' }).status, 1, 'prod history AccessDenied');
  assert.notEqual(run({ ...good, [STAGING_TAG]: 'not json' }).status, 0, 'garbage');
});

maybe('prod gate: a tag prod already ran may roll back, whatever staging runs', () => {
  const run = (files) =>
    withSandbox(SSM_STUB, (sb) => {
      for (const [k, v] of Object.entries(files)) sb.write(k, v);
      return sb.run('prod-gate.sh', [], { TAG });
    });
  const staging = { [STAGING_TAG]: param(OTHER, iso(5 * HOUR)) };
  assert.equal(run({ ...staging, [PROD_HISTORY]: hist(OTHER, TAG) }).status, 0, 'in prod history');
  assert.equal(run({ ...staging, [PROD_HISTORY]: hist(OTHER, TAG), [STAGING_MARKER]: param(OTHER, iso(HOUR)) }).status, 0, 'even with staging unsettled');
  assert.equal(run({ ...staging, [PROD_HISTORY]: hist('sha-aaaaaaaaaaaa') }).status, 1, 'a tag prod never ran does not');
  assert.equal(run({}).status, 1);
});

// -- check-account.sh --
const STS_STUB = 'cat "$STUB/account"';
maybe('check-account: Terraform, the CLI profile and the repository variables must name the same accounts', () => {
  const vars = (account, shared) => `account_id = "${account}"\nshared_account_id = "${shared}"\ntemporal_namespace = "x"\n`;
  const run = ({ tfvars, profile = '222222222222', expected = '222222222222', shared = '111111111111' }) =>
    withSandbox(STS_STUB, (sb) => {
      sb.write('account', profile);
      sb.write('tfvars', tfvars);
      return sb.run('check-account.sh', [path.join(sb.dir, 'tfvars')], { EXPECTED_ACCOUNT: expected, EXPECTED_SHARED: shared });
    });
  assert.equal(run({ tfvars: vars('222222222222', '111111111111') }).status, 0);
  const wrongTf = run({ tfvars: vars('999999999999', '111111111111') });
  assert.equal(wrongTf.status, 1);
  assert.match(wrongTf.stdout, /account_id \(999999999999\)/);
  const wrongProfile = run({ tfvars: vars('222222222222', '111111111111'), profile: '333333333333' });
  assert.equal(wrongProfile.status, 1);
  assert.match(wrongProfile.stdout, /answers as account 333333333333/);
  assert.equal(run({ tfvars: vars('222222222222', '888888888888') }).status, 1, 'shared account differs');
  assert.equal(run({ tfvars: 'shared_account_id = "111111111111"\n' }).status, 1, 'account_id missing');
  assert.equal(run({ tfvars: `${vars('222222222222', '111111111111')}account_id = "999999999999"\n` }).status, 1, 'account_id twice');
});

maybe('configure-profiles writes a deploy and a staging profile and refuses a bad account id', () => {
  withSandbox('', (sb) => {
    const env = { ENVIRONMENT: 'prod', STAGING_ACCOUNT: '222222222222', PROD_ACCOUNT: '333333333333', AWS_REGION: 'us-east-1', GITHUB_RUN_ID: '7', AWS_CONFIG_FILE: path.join(sb.dir, 'cfg') };
    assert.equal(sb.run('configure-profiles.sh', [], env).status, 0);
    const cfg = fs.readFileSync(path.join(sb.dir, 'cfg'), 'utf8');
    assert.match(cfg, /\[profile deploy\]\nrole_arn = arn:aws:iam::333333333333:role\/zuz-deploy/);
    assert.match(cfg, /\[profile staging\]\nrole_arn = arn:aws:iam::222222222222:role\/zuz-deploy/);
    assert.equal(sb.run('configure-profiles.sh', [], { ...env, PROD_ACCOUNT: '' }).status, 1);
    assert.equal(sb.run('configure-profiles.sh', [], { ...env, ENVIRONMENT: 'staging', STAGING_ACCOUNT: '12345' }).status, 1);
  });
});

// -- run-migrate.sh --
const CFG = JSON.stringify({ cluster: 'zuz-staging', task_definition: 'zuz-staging-migrate', container: 'migrate', network_configuration: { subnets: ['subnet-a'], security_groups: ['sg-1'], assign_public_ip: false } });
const migrateStub = (image = `${REG}/zuz/migrate@${DIG.migrate}`) => `
case "$2" in
  describe-task-definition) echo '{"taskDefinitionArn":"arn:td/migrate:9","containerDefinitions":[{"name":"migrate","image":"${image}"}]}' ;;
  run-task) echo '{"tasks":[{"taskArn":"arn:task/1"}],"failures":[]}' ;;
  describe-tasks)
    n=$(( $(cat "$STUB/n" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB/n"
    f="$STUB/describe_$n"; [ -f "$f" ] || f="$STUB/describe_last"
    if [ "$(cat "$f")" = "FAIL" ]; then echo "ThrottlingException" >&2; exit 254; fi
    cat "$f" ;;
  stop-task) echo '{}' ;;
  logs) echo "ok   roles" ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`;
const stopped = (exit) => JSON.stringify({ tasks: [{ lastStatus: 'STOPPED', stoppedReason: 'Essential container exited', containers: [{ name: 'migrate', ...(exit === undefined ? {} : { exitCode: exit }) }] }] });
const running = JSON.stringify({ tasks: [{ lastStatus: 'RUNNING', containers: [{ name: 'migrate' }] }] });

function migrate(files, extra = {}, image) {
  return withSandbox(migrateStub(image), (sb) => {
    sb.write('cfg.json', CFG);
    for (const [k, v] of Object.entries(files)) sb.write(k, v);
    const r = sb.run('run-migrate.sh', [path.join(sb.dir, 'cfg.json')], { TAG, DIGESTS, GITHUB_RUN_ID: '42', POLL_SECONDS: '0', RETRY_SECONDS: '0', ...extra });
    return { ...r, calls: sb.calls() };
  });
}

maybe('run-migrate: exit 0 passes; any other exit code, or none, fails; the task is not stopped once it stopped itself', () => {
  const ok = migrate({ describe_1: running, describe_last: stopped(0) });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.match(ok.stdout, /exited 0/);
  assert.match(ok.calls, /run-task .*--task-definition arn:td\/migrate:9/);
  assert.match(ok.calls, /assignPublicIp":"DISABLED"/);
  assert.doesNotMatch(ok.calls, /stop-task/);

  const bad = migrate({ describe_last: stopped(1) });
  assert.equal(bad.status, 1);
  assert.match(bad.stdout, /exited with 1/);
  assert.doesNotMatch(bad.calls, /stop-task/);

  const none = migrate({ describe_last: stopped(undefined) });
  assert.equal(none.status, 1, 'a container that never reported an exit code');
  assert.match(none.stdout, /exited with none/);
});

maybe('run-migrate: refuses a task definition that is not the record\'s migrate digest, before running anything (T-0088)', () => {
  for (const image of [`${REG}/zuz/migrate:${OTHER}`, `${REG}/zuz/migrate:${TAG}`, `${REG}/zuz/migrate@${hex('f')}`, `${REG}/zuz/api@${DIG.migrate}`, `${REG}/zuz/migrate@${DIG.migrate}:${TAG}`]) {
    const r = migrate({ describe_last: stopped(0) }, {}, image);
    assert.equal(r.status, 1, image);
    assert.match(r.stdout, /refusing to migrate with another image/, image);
    assert.doesNotMatch(r.calls, /run-task/, image);
  }
  // DIGESTS missing or malformed: nothing runs.
  for (const digests of ['', '{}', JSON.stringify({ ...DIG, migrate: TAG })]) {
    const r = migrate({ describe_last: stopped(0) }, { DIGESTS: digests });
    assert.equal(r.status, 1, digests);
    assert.doesNotMatch(r.calls, /run-task/, digests);
  }
});

maybe('run-migrate: transient describe-tasks failures are retried; persistent ones stop the task', () => {
  const transient = migrate({ describe_1: 'FAIL', describe_2: 'FAIL', describe_3: running, describe_last: stopped(0) });
  assert.equal(transient.status, 0, transient.stdout + transient.stderr);
  assert.doesNotMatch(transient.calls, /stop-task/);

  const dead = migrate({ describe_last: 'FAIL' });
  assert.equal(dead.status, 1);
  assert.match(dead.calls, /stop-task .*--task arn:task\/1/, 'the task is stopped when polling gives up');
});

maybe('run-migrate: a task that outlives the deadline is stopped', () => {
  const r = migrate({ describe_last: running }, { DEADLINE_SECONDS: '0' });
  assert.equal(r.status, 1);
  assert.match(r.calls, /stop-task/);
});

maybe('run-migrate: a cancelled run (SIGTERM) stops the task', async () => {
  const sb = sandbox(migrateStub());
  try {
    sb.write('cfg.json', CFG);
    sb.write('describe_last', running);
    const child = spawn('bash', [path.join(scriptDir, 'run-migrate.sh'), path.join(sb.dir, 'cfg.json')], { env: sb.env({ TAG, DIGESTS, GITHUB_RUN_ID: '42', POLL_SECONDS: '1', RETRY_SECONDS: '0' }) });
    const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));
    for (let i = 0; i < 100 && !/describe-tasks/.test(sb.calls()); i += 1) await sleep(50);
    assert.match(sb.calls(), /describe-tasks/, 'the script reached its wait loop');
    child.kill('SIGTERM');
    const { code } = await exited;
    assert.notEqual(code, 0);
    assert.match(sb.calls(), /stop-task/);
  } finally {
    sb.done();
  }
});

// -- check-services.sh --
const servicesStub = `
case "$2" in
  wait) [ -f "$STUB/wait_fails" ] && exit 255; exit 0 ;;
  describe-services) cat "$STUB/svc_$(printf '%s\\n' "$*" | sed -E 's/.*--services ([^ ]+).*/\\1/')" ;;
  describe-task-definition) cat "$STUB/td_$(printf '%s\\n' "$*" | sed -E 's/.*--task-definition ([^ ]+).*/\\1/' | tr '/:' '__')" ;;
  *) echo "unexpected: $*" >&2; exit 2 ;;
esac
`;
const svc = (deployments) => JSON.stringify({ services: [{ deployments }] });
const dep = (status, rolloutState, taskDefinition) => ({ status, rolloutState, taskDefinition });
const td = (...images) => JSON.stringify({ taskDefinition: { containerDefinitions: images.map((image) => ({ image })) } });
const REPO = `${REG}/zuz/api`;
const API = `${REPO}@${DIG.api}`;

function services(files, names = { 'api-il': 'zuz-staging-api-il' }, digests = DIGESTS) {
  return withSandbox(servicesStub, (sb) => {
    sb.write('names.json', JSON.stringify(names));
    for (const [k, v] of Object.entries(files)) sb.write(k, v);
    return sb.run('check-services.sh', ['zuz-staging', path.join(sb.dir, 'names.json')], { TAG, DIGESTS: digests });
  });
}

maybe('check-services: one COMPLETED deployment on the record\'s digests passes; a rollback, a wrong image or two deployments fail', () => {
  const svcFile = 'svc_zuz-staging-api-il';
  const newTd = 'td_arn_td_api_2';
  const oldTd = 'td_arn_td_api_1';
  const good = services({ [svcFile]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]), [newTd]: td(API) });
  assert.equal(good.status, 0, good.stdout + good.stderr);

  // the circuit breaker rolled back: stable, one COMPLETED deployment, but on the old task definition
  const rolledBack = services({ [svcFile]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:1')]), [oldTd]: td(`${REPO}:${OTHER}`) });
  assert.equal(rolledBack.status, 1);
  assert.match(rolledBack.stdout, /circuit breaker may have rolled it back/);

  assert.equal(services({ [svcFile]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]), [newTd]: td(API, `${REPO}-sidecar:${OTHER}`) }).status, 1, 'one container on another image');
  assert.equal(services({ [svcFile]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2'), dep('ACTIVE', 'COMPLETED', 'arn:td/api:1')]), [newTd]: td(API) }).status, 1, 'two deployments');
  assert.equal(services({ [svcFile]: svc([dep('PRIMARY', 'IN_PROGRESS', 'arn:td/api:2')]), [newTd]: td(API) }).status, 1, 'still rolling');
  assert.equal(services({ [svcFile]: svc([dep('PRIMARY', 'FAILED', 'arn:td/api:2')]), [newTd]: td(API) }).status, 1, 'failed rollout');
  assert.equal(services({ [svcFile]: svc([]) }).status, 1, 'no deployment');
  assert.equal(services({ [svcFile]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]), [newTd]: td() }).status, 1, 'no containers');
  assert.equal(services({}, {}).status, 1, 'no services listed');
  assert.equal(services({ wait_fails: '1', [svcFile]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]), [newTd]: td(API) }).status, 255, 'the stability wait times out (the CLI waiter failed)');
});

maybe('check-services: every service must pass, not only the first', () => {
  const names = { 'api-il': 'zuz-staging-api-il', worker: 'zuz-staging-worker' };
  const r = services(
    {
      'svc_zuz-staging-api-il': svc([dep('PRIMARY', 'COMPLETED', 'arn:td/api:2')]),
      td_arn_td_api_2: td(API),
      'svc_zuz-staging-worker': svc([dep('PRIMARY', 'COMPLETED', 'arn:td/worker:1')]),
      td_arn_td_worker_1: td(`${REPO}:${OTHER}`),
    },
    names,
  );
  assert.equal(r.status, 1);
  assert.match(r.stdout, /zuz-staging-worker/);
  assert.match(r.stdout, /zuz-staging-api-il: stable on/);
});

maybe('check-services (T-0088): containers are keyed by the repository in the image, not the service name', () => {
  const one = (image, name = 'zuz-staging-jit-il', digests = DIGESTS) =>
    services({ [`svc_${name}`]: svc([dep('PRIMARY', 'COMPLETED', 'arn:td/x:1')]), td_arn_td_x_1: td(...[image].flat()) }, { s: name }, digests).status;
  // the jit service runs the api image by the api digest: stable
  assert.equal(one(API), 0);
  assert.equal(one([`${REG}/zuz/worker@${DIG.worker}`], 'zuz-staging-worker-il'), 0);
  assert.equal(one([`${REG}/zuz/admin@${DIG.admin}`, `${REG}/zuz/console@${DIG.console}`], 'zuz-staging-admin'), 0, 'each container by its own repository');
  // wrong: a tag, another repository's digest, a repository not among the five, a digest plus a tag, a preview repository
  assert.equal(one(`${REPO}:${TAG}`), 1, 'on the tag');
  assert.equal(one(`${REPO}@${DIG.worker}`), 1, 'the api repository on the worker digest');
  assert.equal(one(`${REG}/zuz/jit@${DIG.api}`), 1, 'a jit repository is not one of the five keys');
  assert.equal(one(`${REG}/zuz/api@${hex('f')}`), 1, 'another digest');
  assert.equal(one(`${REG}/zuz-preview/api@${DIG.api}`), 1, 'a preview repository');
  assert.equal(one(`${API}:${TAG}`), 1, 'trailing text after the digest');
  assert.equal(one([API, `${REPO}:${TAG}`]), 1, 'one good container does not excuse another');
  // DIGESTS missing or malformed fails before anything is judged stable
  for (const digests of ['', '{}', JSON.stringify({ ...DIG, jit: DIG.api })]) assert.equal(one(API, 'zuz-staging-jit-il', digests), 1, digests);
});

// ---- T-0088: deploy by the digests of the release record, never by tag ---------------------------------------------------------

const recordStep = () => verify.steps[stepIndex(verify, /Read the release record and check every digest is in ECR/)];

// A stub `aws` for the verify step: `ssm get-parameter` answers from $STUB/record (NOTFOUND, DENIED or the value); `ecr describe-images`
// by digest answers when the digest is listed in $STUB/ecr_digests, by tag from $STUB/ecr_tag_<app>.
const VERIFY_STUB = `
if [ "$1" = ssm ]; then
  c="$(cat "$STUB/record" 2>/dev/null || echo NOTFOUND)"
  case "$c" in
    NOTFOUND) echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 254 ;;
    DENIED) echo "An error occurred (AccessDeniedException) when calling the GetParameter operation" >&2; exit 254 ;;
    THROTTLED) echo "An error occurred (ThrottlingException)" >&2; exit 254 ;;
  esac
  printf '%s\\n' "$c"; exit 0
fi
if [ "$1" = ecr ]; then
  repo=""; ids=""
  while [ $# -gt 0 ]; do case "$1" in --repository-name) repo="$2" ;; --image-ids) ids="$2" ;; esac; shift; done
  app="\${repo#zuz/}"
  case "$ids" in
    imageDigest=*) d="\${ids#imageDigest=}"
      if grep -qxF "$d" "$STUB/ecr_digests" 2>/dev/null; then echo "$d"; exit 0; fi ;;
    imageTag=*) if [ -f "$STUB/ecr_tag_$app" ]; then cat "$STUB/ecr_tag_$app"; exit 0; fi ;;
  esac
  echo "An error occurred (ImageNotFoundException) when calling the DescribeImages operation" >&2; exit 254
fi
echo "unexpected: $*" >&2; exit 2
`;

function verifyRecord({ record, ecr = Object.values(DIG), tags = {} } = {}) {
  return withSandbox(VERIFY_STUB, (sb) => {
    if (record !== undefined) sb.write('record', record);
    sb.write('ecr_digests', `${ecr.join('\n')}\n`);
    for (const [app, d] of Object.entries(tags)) if (d !== undefined) sb.write(`ecr_tag_${app}`, d);
    sb.write('out', '');
    sb.write('summary', '');
    const r = spawnSync('bash', ['-e', '-c', recordStep().props['run']], {
      env: sb.env({ TAG, REGISTRY_ID: '111111111111', GITHUB_OUTPUT: path.join(sb.dir, 'out'), GITHUB_STEP_SUMMARY: path.join(sb.dir, 'summary') }),
      encoding: 'utf8',
    });
    const out = Object.fromEntries(fs.readFileSync(path.join(sb.dir, 'out'), 'utf8').split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
    return { ...r, out, calls: sb.calls() };
  });
}

test('T-0088: verify reads the record with the non-prod CI role and hands the digests to deploy as a job output', () => {
  const step = recordStep();
  assert.equal(step.props['id'], 'record');
  assert.match(step.props['run'], /name="\/zuz\/release\/images\/\$\{TAG\}"/);
  // No switch turns the record off (reviewer-money, #647): nothing in the workflow reads a variable that could.
  assert.doesNotMatch(text, /RELEASE_RECORD_REQUIRED|REQUIRE_RECORD/);
  assert.doesNotMatch(step.props['run'], /imageTag=/, 'no image is resolved from the tag');
  assert.match(verify.lines.join('\n'), /^ {4}outputs:\n {6}digests: \$\{\{ steps\.record\.outputs\.digests \}\}$/m);
  assert.ok(stepIndex(verify, /Assume the CI role/) < stepIndex(verify, /Read the release record/));
  // The old "every image exists for the tag" check is gone: the record's digests are what is checked, and what is deployed.
  assert.equal(verify.steps.findIndex((s) => /Every image exists in ECR for the tag/.test(s.name)), -1);
});

maybe('T-0088 verify: a good record passes; its compact images JSON is the job output; each digest is looked up in zuz/<app>', () => {
  const r = verifyRecord({ record: RECORD() });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(r.out.digests, JSON.stringify(Object.fromEntries(APPS.map((a) => [a, DIG[a]]))));
  assert.match(r.calls, new RegExp(`ssm get-parameter --name /zuz/release/images/${TAG} --query Parameter\\.Value --output text`));
  for (const app of APPS) assert.match(r.calls, new RegExp(`ecr describe-images --registry-id 111111111111 --repository-name zuz/${app} --image-ids imageDigest=${DIG[app]}`));
  assert.doesNotMatch(r.calls, /imageTag=/, 'no image is looked up by tag');
});

maybe('T-0088 verify: no record fails with "Run release.yml for that commit first", naming the tag and the parameter, even when the tag is in ECR', () => {
  // A release that failed its scan gate pushed its images but wrote no record: those images must never deploy.
  const tags = Object.fromEntries(APPS.map((a) => [a, DIG[a]]));
  const r = verifyRecord({ record: 'NOTFOUND', tags });
  assert.equal(r.status, 1);
  assert.match(r.stdout, /Run release\.yml for that commit first/);
  assert.match(r.stdout, new RegExp(`/zuz/release/images/${TAG} for ${TAG}`));
  assert.equal(r.out.digests, undefined);
  assert.doesNotMatch(r.calls, /ecr describe-images/, 'nothing is looked up, by tag or otherwise');
});

maybe('T-0088 verify: a record of another tag, with other keys, or with a malformed digest fails', () => {
  const bad = [
    RECORD({ tag: OTHER }),
    RECORD({ images: { ...DIG, jit: DIG.api } }),
    RECORD({ images: Object.fromEntries(Object.entries(DIG).filter(([k]) => k !== 'console')) }),
    RECORD({ images: { ...DIG, api: 'sha256:ABC' } }),
    RECORD({ images: { ...DIG, api: hex('A') } }),
    RECORD({ images: { ...DIG, api: `${hex('a')}\n` } }),
    RECORD({ images: { ...DIG, api: TAG } }),
    RECORD({ images: { ...DIG, worker: 7 } }),
    RECORD({ images: [] }),
    'not json',
    '"just a string"',
  ];
  for (const record of bad) {
    const r = verifyRecord({ record });
    assert.equal(r.status, 1, record);
    assert.equal(r.out.digests, undefined, record);
    assert.doesNotMatch(r.calls, /ecr describe-images/, `${record}: refused before any image lookup`);
  }
});

maybe('T-0088 verify: every recorded digest must exist in its repository', () => {
  const r = verifyRecord({ record: RECORD(), ecr: Object.values(DIG).filter((d) => d !== DIG.worker) });
  assert.equal(r.status, 1);
  assert.match(r.stdout, new RegExp(`zuz/worker@${DIG.worker}`));
  assert.equal(r.out.digests, undefined);
});

maybe('T-0088 verify: an AccessDenied or any other error reading the record fails, naming the tag and the parameter', () => {
  const tags = Object.fromEntries(APPS.map((a) => [a, DIG[a]]));
  for (const record of ['DENIED', 'THROTTLED']) {
    const r = verifyRecord({ record, tags });
    assert.equal(r.status, 1, record);
    assert.match(r.stdout, new RegExp(`Could not read the release record /zuz/release/images/${TAG} for ${TAG}`), record);
    assert.equal(r.out.digests, undefined);
    assert.doesNotMatch(r.calls, /ecr describe-images/, record);
  }
});

const digestsStep = () => deploy.steps[stepIndex(deploy, /Check the release digests and write them for Terraform/)];

test('T-0088 deploy: the digests are checked again before any AWS call and written for Terraform before both plans', () => {
  assert.match(deploy.lines.join('\n'), /^ {6}DIGESTS: \$\{\{ needs\.verify\.outputs\.digests \}\}$/m);
  const at = stepIndex(deploy, /Check the release digests and write them for Terraform/);
  const firstAws = deploy.steps.findIndex((s) => (s.props['uses'] ?? '').startsWith('aws-actions/configure-aws-credentials'));
  assert.ok(at < firstAws, 'before the first role is assumed');
  assert.ok(at < stepIndex(deploy, /Plan the migrate task definition only/));
  assert.ok(at < stepIndex(deploy, /Plan the whole root/));
  assert.match(digestsStep().props['run'], /> digests\.auto\.tfvars\.json/);
  // Both plans still pass the tag (it names the release); no image is chosen by tag.
  for (const re of [/Plan the migrate task definition only/, /Plan the whole root/]) {
    const run = deploy.steps[stepIndex(deploy, re)].props['run'];
    assert.match(run, /-var "image_tag=\$\{TAG\}"/);
    assert.doesNotMatch(run, /image_digests|imageTag/);
  }
  assert.doesNotMatch(runSteps(deploy).map((s) => s.props['run']).join('\n'), /imageTag=|zuz\/[a-z]+:\$\{TAG\}/);
});

maybe('T-0088 deploy: digests.auto.tfvars.json holds {"image_digests": …}; anything else is refused', () => {
  const run = (digests) =>
    withSandbox('', (sb) => {
      const r = spawnSync('bash', ['-e', '-c', digestsStep().props['run']], { cwd: sb.dir, env: sb.env({ DIGESTS: digests }), encoding: 'utf8' });
      const f = path.join(sb.dir, 'digests.auto.tfvars.json');
      return { ...r, file: fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : undefined };
    });
  const ok = run(DIGESTS);
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.deepEqual(ok.file, { image_digests: DIG });
  for (const bad of ['', '{}', 'null', JSON.stringify({ ...DIG, jit: DIG.api }), JSON.stringify({ ...DIG, api: 'sha256:x' }), JSON.stringify({ ...DIG, api: TAG }), '[]', 'not json']) {
    const r = run(bad);
    assert.equal(r.status, 1, bad);
    assert.equal(r.file, undefined, bad);
  }
});

test('T-0088: the six image lines of both roots run zuz/<repo>@image_digests[<repo>], the jit service on the api digest', () => {
  for (const env of ['staging', 'prod']) {
    const main = tf(`envs/${env}/main.tf`);
    const images = [...main.matchAll(/^\s+image\s+= "(.*)"$/gm)].map((m) => m[1]);
    assert.deepEqual(images, ['migrate', 'api', 'api', 'worker', 'admin', 'console'].map((r) => `\${var.ecr_registry}/zuz/${r}@\${var.image_digests["${r}"]}`), env);
    assert.match(main, /IMAGE_TAG = var\.image_tag/, `${env}: the tag still names the release (T-0095)`);
    assert.doesNotMatch(main, /:\$\{var\.image_tag\}/, env);
  }
});

// ---- previews push only to the preview repositories (T-0086) ------------------------------------------------------------------
// The non-prod role, which every pull-request preview job assumes, may push only to zuz-preview/<app>; release images (zuz/<app>) are
// pushed by release.yml alone, as zuz-github-release. So preview.yml and the preview stack must use the preview repositories.

test('T-0086: every image preview.yml pushes is zuz-preview/<app> at the pr-<n>-<sha> tag, and no tag names /zuz/', () => {
  const preview = wf('preview.yml');
  const tags = [...preview.matchAll(/^\s+tags: (.*)$/gm)].map((m) => m[1]);
  assert.deepEqual(tags, ['api', 'worker', 'admin'].map((app) => `\${{ steps.ecr.outputs.registry }}/zuz-preview/${app}:\${{ env.IMAGE_TAG }}`));
  for (const t of tags) assert.doesNotMatch(t, /\/zuz\//);
  assert.doesNotMatch(preview, /\/zuz\/(api|worker|admin|console|migrate)\b/);
  // The tag is unchanged: unique per pull request and head commit.
  assert.match(preview, /^ {2}IMAGE_TAG: pr-\$\{\{ github\.event\.pull_request\.number \}\}-\$\{\{ github\.event\.pull_request\.head\.sha \}\}$/m);
});

test('T-0086: the preview repositories are IMMUTABLE, so preview.yml skips the push of an image whose tag is already there', () => {
  const preview = wf('preview.yml');
  const start = preview.indexOf('- name: Which preview images are already in ECR?');
  assert.ok(start > 0, 'the existing-tag check is missing');
  const check = preview.slice(start, preview.indexOf('\n      - ', start + 1));
  assert.match(check, /id: existing/);
  assert.match(check, /for app in api worker admin; do/);
  assert.match(check, /--repository-name "zuz-preview\/\$\{app\}" --image-ids "imageTag=\$\{IMAGE_TAG\}"/);
  // Only "not found" means build; any other error fails the run rather than pushing blind.
  assert.match(check, /ImageNotFoundException[\s\S]*echo "\$\{app\}=false"[\s\S]*else[\s\S]*exit 1/);
  for (const app of ['api', 'worker', 'admin']) {
    const at = preview.indexOf(`- name: Build and push ${app} image`);
    assert.ok(at > start, `${app} is built after the check`);
    const step = preview.slice(at, preview.indexOf('\n      - ', at + 1));
    assert.match(step, new RegExp(`if: steps\\.existing\\.outputs\\.${app} == 'false'`));
  }
});

test('T-0086: the preview stack runs the api and worker images from zuz-preview/', () => {
  const main = fs.readFileSync(path.join(root, 'infra/preview/main.tf'), 'utf8');
  const images = [...main.matchAll(/^\s+image\s+= "(.*)"$/gm)].map((m) => m[1]);
  assert.deepEqual(images, ['${local.cfg.ecr_registry}/zuz-preview/api:${var.image_tag}', '${local.cfg.ecr_registry}/zuz-preview/worker:${var.image_tag}']);
  assert.doesNotMatch(main, /\/zuz\/(api|worker)\b/);
});

// ---- T-0090: the staging job runs as zuz-github-staging-deploy and writes the record through zuz-deploy-record -------------------

const deployText = () => deploy.lines.join('\n');
const STAGING_DEPLOY = 'arn:aws:iam::111111111111:role/zuz-github-staging-deploy';
const CI = 'arn:aws:iam::111111111111:role/zuz-github-ci';
const CI_PROD = 'arn:aws:iam::111111111111:role/zuz-github-ci-prod';

test('T-0090: the deploy job assumes AWS_STAGING_DEPLOY_ROLE_ARN for staging; AWS_CI_ROLE_ARN is only compared, never assumed', () => {
  assert.match(deployText(), /^ {6}DEPLOY_CI_ROLE: \$\{\{ inputs\.environment == 'prod' && vars\.AWS_CI_ROLE_PROD_ARN \|\| vars\.AWS_STAGING_DEPLOY_ROLE_ARN \}\}$/m);
  // The one mention of AWS_CI_ROLE_ARN in the deploy job is the check step's CI_ROLE, which the staging role must not equal.
  const mentions = deploy.lines.filter((l) => !l.trim().startsWith('#') && l.includes('AWS_CI_ROLE_ARN') && !/echo "::error::/.test(l));
  assert.deepEqual(mentions.map((l) => l.trim()), ['CI_ROLE: ${{ vars.AWS_CI_ROLE_ARN }}']);
  const check = deploy.steps[stepIndex(deploy, /Check the inputs, the variables and the secrets/)];
  assert.match(check.text, /^ {10}CI_ROLE: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}$/m);
  for (const s of deploy.steps) assert.doesNotMatch(s.props['role-to-assume'] ?? '', /AWS_CI_ROLE_ARN/, s.name);
  for (const l of deploy.lines.filter((x) => /role-to-assume:/.test(x))) assert.match(l, /role-to-assume: \$\{\{ env\.DEPLOY_CI_ROLE \}\}$/);
  // verify keeps the non-prod role.
  assert.match(verify.lines.join('\n'), /role-to-assume: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}/);
});

maybe('T-0090: the deploy job\'s input check refuses a staging run whose AWS_STAGING_DEPLOY_ROLE_ARN is unset or another CI role', () => {
  const step = deploy.steps[stepIndex(deploy, /Check the inputs, the variables and the secrets/)];
  assert.match(step.text, /^ {10}STAGING_DEPLOY_ROLE: \$\{\{ vars\.AWS_STAGING_DEPLOY_ROLE_ARN \}\}$/m);
  const base = {
    GITHUB_REF: 'refs/heads/main', TAG, ENVIRONMENT: 'staging', CI_ROLE: CI, CI_ROLE_PROD: CI_PROD, STAGING_DEPLOY_ROLE: STAGING_DEPLOY,
    STAGING_ACCOUNT: '222222222222', SHARED_ACCOUNT: '111111111111', PROD_ACCOUNT: '', TFVARS: 'account_id = "222222222222"', PAGER: 'https://pager.example/x',
  };
  const run = (extra) => spawnSync('bash', ['-e', '-c', step.props['run']], { env: { PATH: process.env['PATH'], ...base, ...extra }, encoding: 'utf8' });
  assert.equal(run({}).status, 0, run({}).stdout);
  for (const [why, extra] of [
    ['unset', { STAGING_DEPLOY_ROLE: '' }],
    ['equal to AWS_CI_ROLE_ARN', { STAGING_DEPLOY_ROLE: CI }],
    ['equal to AWS_CI_ROLE_PROD_ARN', { STAGING_DEPLOY_ROLE: CI_PROD }],
  ]) {
    const r = run(extra);
    assert.equal(r.status, 1, why);
    assert.match(r.stdout, /AWS_STAGING_DEPLOY_ROLE_ARN/, why);
  }
  // A prod run does not need the staging role (prod keeps its own checks).
  assert.equal(run({ ENVIRONMENT: 'prod', PROD_ACCOUNT: '333333333333', STAGING_DEPLOY_ROLE: '' }).status, 0);
  assert.equal(run({ ENVIRONMENT: 'prod', PROD_ACCOUNT: '333333333333', CI_ROLE_PROD: CI }).status, 1, 'prod role equal to the non-prod role');
  // The check runs before any role is assumed.
  const firstAws = deploy.steps.findIndex((s) => (s.props['uses'] ?? '').startsWith('aws-actions/configure-aws-credentials'));
  assert.ok(deploy.steps.indexOf(step) < firstAws);
});

maybe('T-0090 configure-profiles: the record profile is opt-in, staging only, and leaves deploy and staging unchanged', () => {
  withSandbox('', (sb) => {
    const cfgFile = path.join(sb.dir, 'cfg');
    const env = { ENVIRONMENT: 'staging', STAGING_ACCOUNT: '222222222222', PROD_ACCOUNT: '333333333333', AWS_REGION: 'us-east-1', GITHUB_RUN_ID: '7', AWS_CONFIG_FILE: cfgFile };
    const write = (extra) => {
      fs.rmSync(cfgFile, { force: true });
      const r = sb.run('configure-profiles.sh', [], { ...env, ...extra });
      return { ...r, cfg: fs.existsSync(cfgFile) ? fs.readFileSync(cfgFile, 'utf8') : '' };
    };
    const without = write({});
    assert.equal(without.status, 0, without.stderr);
    assert.doesNotMatch(without.cfg, /\[profile record\]|zuz-deploy-record/);
    const withRecord = write({ WITH_RECORD_PROFILE: '1' });
    assert.equal(withRecord.status, 0, withRecord.stdout + withRecord.stderr);
    const record = /\[profile record\]\n((?:[^\n[]+\n?)+)/.exec(withRecord.cfg);
    assert.ok(record, withRecord.cfg);
    assert.match(record[1], /^role_arn = arn:aws:iam::222222222222:role\/zuz-deploy-record$/m);
    assert.match(record[1], /^credential_source = Environment$/m);
    assert.match(record[1], /^role_session_name = \S*7\S*$/m, 'the session names the run');
    // The deploy and staging profiles are exactly what they are without the record profile.
    assert.ok(withRecord.cfg.startsWith(without.cfg.trimEnd()), 'deploy and staging profiles unchanged');
    // Prod never gets one, with or without the switch.
    const prod = write({ ENVIRONMENT: 'prod' });
    assert.equal(prod.status, 0);
    assert.doesNotMatch(prod.cfg, /\[profile record\]|zuz-deploy-record/);
    assert.equal(write({ ENVIRONMENT: 'prod', WITH_RECORD_PROFILE: '1' }).status, 1, 'WITH_RECORD_PROFILE=1 with prod fails');
  });
  // deploy.yml opts in for staging only; deploy-web.yml never does, so its job has no record profile.
  const configure = deploy.steps[stepIndex(deploy, /Configure the deploy-role profiles/)];
  assert.match(configure.text, /^ {10}WITH_RECORD_PROFILE: \$\{\{ inputs\.environment == 'staging' && '1' \|\| '' \}\}$/m);
  assert.doesNotMatch(wf('deploy-web.yml'), /WITH_RECORD_PROFILE/);
});

test('T-0090: every record write passes --type String and goes through "$RECORD_PROFILE"; the previous-tag read stays on deploy', () => {
  assert.match(deployText(), /^ {6}RECORD_PROFILE: \$\{\{ inputs\.environment == 'staging' && 'record' \|\| 'deploy' \}\}$/m);
  const code = runSteps(deploy).flatMap((s) => s.props['run'].split('\n')).filter((l) => !l.trim().startsWith('#'));
  const writes = code.filter((l) => /aws ssm (put-parameter|delete-parameter)/.test(l));
  assert.equal(writes.length, 4, writes.join('\n'));
  for (const w of writes) {
    assert.match(w, /--profile "\$RECORD_PROFILE"/, w);
    assert.doesNotMatch(w, /--profile deploy\b/, w);
  }
  for (const name of ['deployed-image-tag', 'deployed-at', 'deploy-in-progress']) {
    const put = writes.find((w) => /put-parameter/.test(w) && w.includes(`/${name}"`));
    assert.ok(put, name);
    assert.match(put, /--type String\b/, name);
    assert.doesNotMatch(put, /SecureString/, name);
  }
  assert.ok(writes.some((w) => /delete-parameter .*deploy-in-progress/.test(w)));
  assert.doesNotMatch(text, /SecureString/);
  // The read of the previous tag stays on zuz-deploy, which may read the record.
  assert.match(deploy.steps[stepIndex(deploy, /previously deployed tag/)].props['run'], /ssm_call get-parameter deploy "\/zuz\/\$\{ENVIRONMENT\}\/deployed-image-tag"/);
});

test('T-0090: the guarded-set check plans the whole root as the full plan does, before the mark and the migrate plan, and applies nothing', () => {
  const at = stepIndex(deploy, /Refuse a deploy that would change the guarded set/);
  const step = deploy.steps[at];
  const run = step.props['run'];
  assert.equal(step.props['if'], "${{ inputs.environment == 'staging' }}");
  assert.match(run, /terraform plan [^\n]*-lock-timeout=10m[^\n]*-var "image_tag=\$\{TAG\}"[^\n]*-out=guard\.tfplan/);
  assert.doesNotMatch(run, /-target/);
  assert.match(run, /terraform show -json guard\.tfplan > guard-plan\.json/);
  assert.match(run, /check-plan\.sh" --refuse-guarded guard-plan\.json/);
  assert.doesNotMatch(run, /terraform apply/);
  assert.doesNotMatch(text.split('\n').filter((l) => !l.trim().startsWith('#')).join('\n'), /terraform apply[^\n]*guard\.tfplan/);
  // Same inputs as the full plan: after both variable files are written (image_digests has no default) and after init.
  assert.ok(stepIndex(deploy, /Check the release digests and write them for Terraform/) < at, 'after digests.auto.tfvars.json');
  assert.ok(stepIndex(deploy, /Write the Terraform variables/) < at, 'after deploy.auto.tfvars');
  assert.ok(stepIndex(deploy, /Terraform init/) < at);
  assert.ok(at < stepIndex(deploy, /Mark the deploy in progress/), 'a refused deploy leaves no marker');
  assert.ok(at < stepIndex(deploy, /Plan the migrate task definition only/));
  // The rule is stated beside the step.
  const head = lines.findIndex((l) => l.includes('- name: Refuse a deploy that would change the guarded set'));
  let from = head;
  while (from > 0 && lines[from - 1].trim().startsWith('#')) from -= 1;
  const comment = lines.slice(from, head).map((l) => l.trim().replace(/^#\s?/, '')).join(' ');
  assert.match(comment, /when a change to the guarded set merges, an operator applies `envs\/staging` before the next deploy/i);
});

const GUARDED = [
  ['aws_iam_role', 'deploy'],
  ['aws_iam_role_policy', 'deploy_iam'],
  ['aws_iam_role_policy', 'deploy_guard'],
  ['aws_iam_role_policy_attachment', 'deploy_power_user'],
  ['aws_iam_role', 'deploy_record'],
  ['aws_iam_role_policy', 'deploy_record'],
  ['aws_iam_policy', 'deploy_boundary'],
];

test('T-0090: every guarded address in check-plan.sh exists in envs/staging, so a rename fails here', () => {
  const script = fs.readFileSync(path.join(scriptDir, 'check-plan.sh'), 'utf8');
  const staging = fs.readdirSync(path.join(root, 'infra/terraform/envs/staging')).filter((f) => f.endsWith('.tf')).map((f) => tf(`envs/staging/${f}`)).join('\n');
  const listed = [...script.matchAll(/^\s+"?(aws_[a-z0-9_]+)\.([a-z0-9_]+)"?\s*$/gm)].map((m) => [m[1], m[2]]);
  assert.deepEqual(listed.map((x) => x.join('.')).sort(), GUARDED.map((x) => x.join('.')).sort(), 'the script lists exactly the guarded set');
  for (const [type, name] of listed) assert.match(staging, new RegExp(`^resource "${type}" "${name}" \\{`, 'm'), `${type}.${name}`);
  assert.match(script, /T-0076/);
  assert.match(script, /decision \(e\)/);
});

const changeOf = (address, type, name, actions, extra = {}) => ({ address, type, name, mode: 'managed', change: { actions }, ...extra });
const planJson = (...changes) => JSON.stringify({ resource_changes: changes });

maybe('T-0090 check-plan --refuse-guarded: a change to any guarded address fails; no-op, read and other resources pass', () => {
  withSandbox('', (sb) => {
    const check = (plan) => {
      sb.write('guard.json', plan);
      return sb.run('check-plan.sh', ['--refuse-guarded', path.join(sb.dir, 'guard.json')]);
    };
    const calm = [
      changeOf('module.api["il"].aws_ecs_service.this', 'aws_ecs_service', 'this', ['update'], { module_address: 'module.api["il"]' }),
      changeOf('module.migrate.aws_ecs_task_definition.this', 'aws_ecs_task_definition', 'this', ['delete', 'create'], { module_address: 'module.migrate' }),
      changeOf('aws_iam_role.deploy', 'aws_iam_role', 'deploy', ['no-op']),
      changeOf('aws_iam_role_policy.deploy_guard[0]', 'aws_iam_role_policy', 'deploy_guard', ['no-op'], { index: 0 }),
      changeOf('aws_iam_role.plan', 'aws_iam_role', 'plan', ['update']),
      // the prod pipeline module's own "deploy" role is not staging's zuz-deploy
      changeOf('module.x.aws_iam_role.deploy', 'aws_iam_role', 'deploy', ['update'], { module_address: 'module.x' }),
    ];
    const ok = check(planJson(...calm, { address: 'data.aws_iam_policy_document.deploy_guard', type: 'aws_iam_policy_document', name: 'deploy_guard', mode: 'data', change: { actions: ['read'] } }));
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.equal(check('{}').status, 0, 'a plan with no changes');
    for (const [type, name] of GUARDED) {
      for (const actions of [['create'], ['update'], ['delete'], ['delete', 'create'], ['create', 'delete']]) {
        for (const index of [undefined, 0, 'x']) {
          const address = `${type}.${name}${index === undefined ? '' : typeof index === 'number' ? `[${index}]` : `["${index}"]`}`;
          const r = check(planJson(...calm, changeOf(address, type, name, actions, index === undefined ? {} : { index })));
          assert.equal(r.status, 1, `${address} ${actions}`);
          assert.ok(r.stdout.includes(`This deploy would change the guarded set (${address}). An operator applies envs/staging first (infra/terraform/README.md); then run this workflow again.`), r.stdout);
        }
      }
    }
    // Several at once are all named.
    const two = check(planJson(changeOf('aws_iam_role_policy.deploy_guard[0]', 'aws_iam_role_policy', 'deploy_guard', ['create'], { index: 0 }), changeOf('aws_iam_policy.deploy_boundary', 'aws_iam_policy', 'deploy_boundary', ['update'])));
    assert.equal(two.status, 1);
    assert.match(two.stdout, /\(aws_iam_role_policy\.deploy_guard\[0\], aws_iam_policy\.deploy_boundary\)|\(aws_iam_policy\.deploy_boundary, aws_iam_role_policy\.deploy_guard\[0\]\)/);
    // A missing or unreadable plan fails rather than passing.
    assert.notEqual(sb.run('check-plan.sh', ['--refuse-guarded', path.join(sb.dir, 'nope.json')]).status, 0);
    sb.write('bad.json', 'not json');
    assert.notEqual(sb.run('check-plan.sh', ['--refuse-guarded', path.join(sb.dir, 'bad.json')]).status, 0);
    assert.notEqual(sb.run('check-plan.sh', ['--refuse-guarded']).status, 0, 'no plan given');
    // The prefix mode is unchanged.
    sb.write('plan.json', planOf(['module.migrate.x', ['update']]));
    assert.equal(sb.run('check-plan.sh', [path.join(sb.dir, 'plan.json'), 'module.migrate.']).status, 0);
    sb.write('plan.json', planOf(['aws_iam_role.deploy', ['update']]));
    assert.equal(sb.run('check-plan.sh', [path.join(sb.dir, 'plan.json'), 'module.migrate.']).status, 1);
  });
});

test('T-0090: preview.yml and deploy-web.yml keep zuz-github-ci and never name the staging-deploy role or zuz-deploy-record', () => {
  for (const name of ['preview.yml', 'deploy-web.yml']) {
    const w = wf(name);
    assert.match(w, /vars\.AWS_CI_ROLE_ARN/, name);
    assert.doesNotMatch(w, /AWS_STAGING_DEPLOY_ROLE_ARN|zuz-deploy-record|zuz-github-staging-deploy/, name);
  }
  assert.match(wf('preview.yml'), /role-to-assume: \$\{\{ vars\.AWS_CI_ROLE_ARN \}\}/);
  assert.match(wf('deploy-web.yml'), /DEPLOY_CI_ROLE: \$\{\{ inputs\.environment == 'prod' && vars\.AWS_CI_ROLE_PROD_ARN \|\| vars\.AWS_CI_ROLE_ARN \}\}/);
});

test('T-0090: both roots default staging_deploy_cutover to true; module.oidc in envs/shared takes the root variable', () => {
  for (const env of ['shared', 'staging']) {
    const v = /variable "staging_deploy_cutover" \{([\s\S]*?)\n\}/.exec(tf(`envs/${env}/variables.tf`))?.[1] ?? '';
    assert.match(v, /^\s+default\s+= true$/m, env);
  }
  assert.match(tf('envs/shared/main.tf'), /^\s+staging_deploy_cutover = var\.staging_deploy_cutover$/m);
});
