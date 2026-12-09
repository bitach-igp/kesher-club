// T-1366: IAM refuses a role trust (assume-role) policy whose statement has "Principal": "*" ("MalformedPolicyDocument: AssumeRolepolicy
// contained an invalid principal: STAR"). The Terraform AWS provider renders principals { type = "*" } as exactly that, so a data
// "aws_iam_policy_document" that feeds an assume_role_policy must say type = "AWS", identifiers = ["*"] ({"AWS":"*"}). Resource policies
// (S3, ECR, KMS, Organizations RCPs) accept the bare form and keep it. This reads the .tf sources; no terraform binary, no AWS.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const TF_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', 'infra', 'terraform');

function tfFiles(dir) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.name === '.terraform' || e.name === 'node_modules') continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...tfFiles(p));
    else if (e.name.endsWith('.tf')) out.push(p);
  }
  return out;
}

// Top-level blocks start at column 0 and end at the first line that is a lone "}" at column 0.
export function blocks(src) {
  const out = [];
  const lines = src.split('\n');
  let cur = null;
  for (const line of lines) {
    if (cur === null) {
      if (/^(data|resource|module|variable|output)\s+"/.test(line)) cur = [line];
    } else {
      cur.push(line);
      if (line === '}') { out.push(cur.join('\n')); cur = null; }
    }
  }
  return out;
}

export function bareStarPrincipals(block) {
  return [...block.matchAll(/principals\s*\{([^}]*)\}/g)].filter((m) => /\btype\s*=\s*"\*"/.test(m[1])).length;
}

export function trustDocNames(files) {
  const names = new Set();
  for (const f of files) {
    for (const m of readFileSync(f, 'utf8').matchAll(/assume_role_policy\s*=\s*data\.aws_iam_policy_document\.([A-Za-z0-9_]+)(?:\[[^\]]*\])?\.json/g)) names.add(m[1]);
  }
  return names;
}

test('the detector sees the bare form and not the AWS form', () => {
  assert.equal(bareStarPrincipals('principals {\n  type = "*"\n  identifiers = ["*"]\n}'), 1);
  assert.equal(bareStarPrincipals('principals {\n  type        = "AWS"\n  identifiers = ["*"]\n}'), 0);
});

test('no data aws_iam_policy_document behind an assume_role_policy uses principals type "*"', () => {
  const files = tfFiles(TF_ROOT);
  const names = trustDocNames(files);
  assert.ok(names.size >= 15, `expected to find the trust documents, found ${names.size}`);
  assert.ok(names.has('trust_prod'), 'trust_prod (modules/oidc) is a trust document');
  const bad = [];
  let seen = 0;
  for (const f of files) {
    for (const b of blocks(readFileSync(f, 'utf8'))) {
      const m = /^data "aws_iam_policy_document" "([^"]+)"/.exec(b);
      if (!m || !names.has(m[1])) continue;
      seen += 1;
      if (bareStarPrincipals(b) > 0) bad.push(`${relative(TF_ROOT, f)}: ${m[1]}`);
    }
  }
  assert.ok(seen >= names.size, 'every trust document name resolves to a block');
  assert.deepEqual(bad, [], 'a trust policy must use type = "AWS", identifiers = ["*"]');
});

test('envs/shared orders every organization-dependent resource after the organization', () => {
  const src = readFileSync(join(TF_ROOT, 'envs', 'shared', 'main.tf'), 'utf8');
  const want = ['aws_organizations_account" "member', 'aws_organizations_account" "prod', 'aws_organizations_policy" "guardrails'];
  for (const w of want) {
    const b = blocks(src).find((x) => x.startsWith(`resource "${w}"`));
    assert.ok(b, `resource ${w} exists`);
    assert.match(b, /depends_on\s*=\s*\[[^\]]*aws_organizations_organization\.this[^\]]*\]/, `${w} depends on the organization`);
  }
});
