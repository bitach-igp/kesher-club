// Tests for tools/release/prod/legacy-account-audit.sh (T-1316): the read-only audit of prod's legacy systems that the owner runs before
// switching on an account-wide control (the S3 account public-access block, the region SCP). Run with `node --test tools/release/*.test.mjs`
// (the root `pnpm test` does). The script runs for real with bash and jq, against a stub `aws` first on the PATH that answers from
// fixtures (skipped where bash or jq is missing). The stub is also the proof of "read-only": it refuses, and logs, any verb that is not
// describe-, list-, get- or simulate-, so a mutating call would fail the run and the test.
//
// Exit codes under test: 0 no failing finding (warnings alone pass), 1 at least one failing finding (or any finding with --strict),
// 2 a usage or read error. --report prints the rows and exits 0 whatever the findings (a read error still exits 2).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const SCRIPT = path.join(root, 'tools/release/prod/legacy-account-audit.sh');
const PROD_MAIN = path.join(root, 'infra/terraform/envs/prod/main.tf');

const haveTools = ['bash', 'jq'].every((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0) && process.platform !== 'win32';
const maybe = haveTools ? test : test.skip;

const ACCOUNT = '111111111111';
const ALLOWED = 'eu-west-1,eu-central-1,us-east-1';
const ENABLED = ['eu-west-1', 'eu-central-1', 'us-east-1', 'us-west-2'];
const OUTSIDE = 'us-west-2';
const IAM_WRITE = ['iam:CreateRole', 'iam:UpdateAssumeRolePolicy', 'iam:PutRolePolicy', 'iam:AttachRolePolicy', 'iam:CreatePolicyVersion', 'iam:CreateUser', 'iam:CreateAccessKey'];

// ---- the stub aws --------------------------------------------------------------------------------------------------------------------
// Every call is appended to $STUB/calls as "<args>". Verbs other than describe-*, list-*, get-* and simulate-* are appended to
// $STUB/mutating and answered with exit 97. Answers come from $STUB/fx/<service>_<subcommand>[__<qualifier>].json, the qualifier being (in
// this order of preference) the --region, --bucket, or the last path part of --policy-source-arn (plus "__oaar" when the simulation's
// resource is OrganizationAccountAccessRole), falling back to the file without qualifier. A sibling .err file answers with that text on
// stderr and exit 254 (the CLI's error exit). No file: an empty object.
const AWS_STUB = `
echo "$*" >> "$STUB/calls"
svc="$1"; sub="$2"
case "$sub" in
  describe-*|list-*|get-*|simulate-*) ;;
  *) echo "$svc $sub" >> "$STUB/mutating"; echo "stub aws: refusing $svc $sub (not read-only)" >&2; exit 97 ;;
esac
region=""; bucket=""; arn=""; res=""
args=("$@")
for ((i=0; i<\${#args[@]}; i++)); do
  case "\${args[$i]}" in
    --region) region="\${args[$((i+1))]}" ;;
    --bucket) bucket="\${args[$((i+1))]}" ;;
    --policy-source-arn) arn="\${args[$((i+1))]}" ;;
    --resource-arns) res="\${args[$((i+1))]}" ;;
  esac
done
quals=()
[ -n "$region" ] && quals+=("$region")
[ -n "$bucket" ] && quals+=("$bucket")
if [ -n "$arn" ]; then
  q="\${arn##*/}"
  case "$res" in *OrganizationAccountAccessRole*) q="\${q}__oaar" ;; esac
  quals+=("$q")
fi
base="$STUB/fx/\${svc}_\${sub}"
for q in "\${quals[@]}" ""; do
  f="$base"; [ -n "$q" ] && f="\${base}__$q"
  if [ -e "$f.err" ]; then cat "$f.err" >&2; exit 254; fi
  if [ -e "$f.json" ]; then cat "$f.json"; exit 0; fi
done
echo '{}'
`;

function baseFixtures() {
  const fx = {
    'sts_get-caller-identity': { Account: ACCOUNT, Arn: `arn:aws:iam::${ACCOUNT}:user/auditor`, UserId: 'AIDAEXAMPLE' },
    'ec2_describe-regions': { Regions: ENABLED.map((RegionName) => ({ RegionName, OptInStatus: 'opt-in-not-required' })) },
    'cloudtrail_describe-trails': {
      trailList: [{ Name: 'org-trail', TrailARN: `arn:aws:cloudtrail:eu-west-1:${ACCOUNT}:trail/org-trail`, HomeRegion: 'eu-west-1', IsOrganizationTrail: true }],
    },
    'ec2_describe-instances': { Reservations: [] },
    'lambda_list-functions': { Functions: [] },
    'rds_describe-db-instances': { DBInstances: [] },
    'opensearch_list-domain-names': { DomainNames: [] },
    'sesv2_list-email-identities': { EmailIdentities: [] },
    'pinpoint-sms-voice-v2_describe-phone-numbers': { PhoneNumbers: [] },
    's3api_list-buckets': { Buckets: [] },
    's3control_get-public-access-block': {
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: true, BlockPublicPolicy: true, RestrictPublicBuckets: true },
    },
    's3control_list-access-points': { AccessPointList: [] },
    'iam_get-account-authorization-details': {
      UserDetailList: [],
      GroupDetailList: [],
      RoleDetailList: [{ RoleName: 'zuz-deploy', Path: '/', Arn: `arn:aws:iam::${ACCOUNT}:role/zuz-deploy` }],
    },
    'iam_simulate-principal-policy': { EvaluationResults: IAM_WRITE.map((EvalActionName) => ({ EvalActionName, EvalDecision: 'implicitDeny' })) },
  };
  return fx;
}

const allowedResults = (actions) => ({ EvaluationResults: actions.map((EvalActionName) => ({ EvalActionName, EvalDecision: 'allowed' })) });

function run(fixtures, args = ['--allowed-regions', ALLOWED], { errors = {} } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-test-'));
  try {
    const stub = path.join(dir, 'stub');
    const bin = path.join(dir, 'bin');
    fs.mkdirSync(path.join(stub, 'fx'), { recursive: true });
    fs.mkdirSync(bin);
    for (const [k, v] of Object.entries(fixtures)) fs.writeFileSync(path.join(stub, 'fx', `${k}.json`), JSON.stringify(v));
    for (const [k, v] of Object.entries(errors)) fs.writeFileSync(path.join(stub, 'fx', `${k}.err`), v);
    fs.writeFileSync(path.join(bin, 'aws'), `#!/usr/bin/env bash\n${AWS_STUB}`, { mode: 0o755 });
    const r = spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf8',
      env: { PATH: `${bin}:${process.env.PATH}`, STUB: stub, HOME: dir, AWS_CONFIG_FILE: '/dev/null', AWS_SHARED_CREDENTIALS_FILE: '/dev/null' },
    });
    const read = (f) => (fs.existsSync(path.join(stub, f)) ? fs.readFileSync(path.join(stub, f), 'utf8') : '');
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, calls: read('calls').split('\n').filter(Boolean), mutating: read('mutating') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const rows = (out) => out.split('\n').filter(Boolean).map((l) => l.split('\t'));
const findings = (out) => rows(out).filter((c) => c[0] !== 'INFO'); // INFO rows report state, they are not findings
// Every run in this file goes through here so that none can slip past the read-only check.
function audited(fixtures, args, opts) {
  const r = run(fixtures, args, opts);
  assert.equal(r.mutating, '', `the audit made a mutating call: ${r.mutating}`);
  for (const c of r.calls) assert.match(c, /^\S+ (describe|list|get|simulate)-/, `non read-only call: ${c}`);
  return r;
}

// ---- the stub itself ----------------------------------------------------------------------------------------------------------------

maybe('the stub aws refuses every verb that is not describe-, list-, get- or simulate- (so it can prove the audit read-only)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-stub-'));
  try {
    fs.mkdirSync(path.join(dir, 'fx'));
    fs.writeFileSync(path.join(dir, 'aws'), `#!/usr/bin/env bash\n${AWS_STUB}`, { mode: 0o755 });
    for (const sub of ['put-account-public-access-block', 'delete-trail', 'create-role', 'update-assume-role-policy', 'attach-role-policy', 'invoke', 'tag-resource']) {
      const r = spawnSync(path.join(dir, 'aws'), ['x', sub], { env: { PATH: process.env.PATH, STUB: dir }, encoding: 'utf8' });
      assert.equal(r.status, 97, sub);
    }
    const ok = spawnSync(path.join(dir, 'aws'), ['iam', 'get-account-authorization-details'], { env: { PATH: process.env.PATH, STUB: dir }, encoding: 'utf8' });
    assert.equal(ok.status, 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the script text names no mutating AWS verb', () => {
  const text = fs.readFileSync(SCRIPT, 'utf8');
  const bad = text.match(/\b(create|put|delete|update|attach|detach|modify|set|tag|untag|start|stop|terminate|invoke|enable|disable|remove|add|reset|restore|run|send|publish|write|import|copy)-[a-z][a-z-]*/gi);
  assert.equal(bad, null, `mutating-looking verbs in the script: ${bad}`);
});

// ---- the checks -----------------------------------------------------------------------------------------------------------------------

maybe('a clean account exits 0 with no rows, having made read calls only', () => {
  const r = audited(baseFixtures());
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(findings(r.stdout), []);
  assert.ok(r.calls.length > 5);
});

maybe('without --allowed-regions the script refuses (exit 2) and calls nothing', () => {
  const r = audited(baseFixtures(), []);
  assert.equal(r.status, 2);
  assert.match(r.stderr, /allowed-regions/);
  assert.equal(r.calls.length, 0);
});

maybe('(a) a Lambda function in a region outside the list exits 1 and names the region and the function', () => {
  const fx = baseFixtures();
  fx[`lambda_list-functions__${OUTSIDE}`] = { Functions: [{ FunctionName: 'legacy-etl', FunctionArn: `arn:aws:lambda:${OUTSIDE}:${ACCOUNT}:function:legacy-etl` }] };
  const r = audited(fx);
  assert.equal(r.status, 1, r.stderr);
  const row = rows(r.stdout).find((c) => c[0] === 'FAIL' && c[1] === 'region');
  assert.ok(row, r.stdout);
  assert.equal(row[2], OUTSIDE);
  assert.match(row.join(' '), /lambda/i);
  assert.match(row.join(' '), /legacy-etl/);
});

const REGION_CASES = {
  'EC2 instance': [`ec2_describe-instances__${OUTSIDE}`, { Reservations: [{ Instances: [{ InstanceId: 'i-0legacyexchange' }] }] }, 'i-0legacyexchange'],
  'RDS instance': [`rds_describe-db-instances__${OUTSIDE}`, { DBInstances: [{ DBInstanceIdentifier: 'legacy-mariadb' }] }, 'legacy-mariadb'],
  'OpenSearch domain': [`opensearch_list-domain-names__${OUTSIDE}`, { DomainNames: [{ DomainName: 'legacy-search' }] }, 'legacy-search'],
  'SES identity': [`sesv2_list-email-identities__${OUTSIDE}`, { EmailIdentities: [{ IdentityName: 'legacy.example' }] }, 'legacy.example'],
  'End User Messaging number': [`pinpoint-sms-voice-v2_describe-phone-numbers__${OUTSIDE}`, { PhoneNumbers: [{ PhoneNumberId: 'phone-legacy0123' }] }, 'phone-legacy0123'],
};
for (const [label, [key, body, id]] of Object.entries(REGION_CASES)) {
  maybe(`(a) an ${label} in a region outside the list exits 1`, () => {
    const fx = baseFixtures();
    fx[key] = body;
    const r = audited(fx);
    assert.equal(r.status, 1, r.stderr);
    assert.ok(rows(r.stdout).some((c) => c[0] === 'FAIL' && c[1] === 'region' && c[2] === OUTSIDE && c.join(' ').includes(id)), r.stdout);
  });
}

maybe('(a) the same resources inside the allowed regions are not findings', () => {
  const fx = baseFixtures();
  fx['lambda_list-functions__eu-west-1'] = { Functions: [{ FunctionName: 'legacy-etl' }] };
  fx['rds_describe-db-instances__eu-central-1'] = { DBInstances: [{ DBInstanceIdentifier: 'legacy-mariadb' }] };
  const r = audited(fx);
  assert.equal(r.status, 0, r.stdout);
  assert.deepEqual(findings(r.stdout), []);
});

maybe('(a) an S3 bucket is placed by get-bucket-location: outside the list fails; null (us-east-1) and EU (eu-west-1) pass', () => {
  const fx = baseFixtures();
  fx['s3api_list-buckets'] = { Buckets: [{ Name: 'legacy-west' }, { Name: 'legacy-virginia' }, { Name: 'legacy-eu' }] };
  fx['s3api_get-bucket-location__legacy-west'] = { LocationConstraint: OUTSIDE };
  fx['s3api_get-bucket-location__legacy-virginia'] = { LocationConstraint: null };
  fx['s3api_get-bucket-location__legacy-eu'] = { LocationConstraint: 'EU' };
  const r = audited(fx);
  assert.equal(r.status, 1, r.stderr);
  const found = rows(r.stdout).filter((c) => c[0] === 'FAIL' && c[1] === 'region');
  assert.equal(found.length, 1, r.stdout);
  assert.match(found[0].join(' '), /legacy-west/);
  assert.equal(found[0][2], OUTSIDE);
});

maybe('(b) a trail that is not the organization trail exits 1; an organization trail alone passes', () => {
  const fx = baseFixtures();
  fx['cloudtrail_describe-trails'] = {
    trailList: [
      { Name: 'org-trail', TrailARN: `arn:aws:cloudtrail:eu-west-1:${ACCOUNT}:trail/org-trail`, HomeRegion: 'eu-west-1', IsOrganizationTrail: true },
      { Name: 'legacy-trail', TrailARN: `arn:aws:cloudtrail:eu-west-1:${ACCOUNT}:trail/legacy-trail`, HomeRegion: 'eu-west-1', IsOrganizationTrail: false },
    ],
  };
  const r = audited(fx);
  assert.equal(r.status, 1, r.stderr);
  const found = rows(r.stdout).filter((c) => c[0] === 'FAIL' && c[1] === 'trail');
  assert.equal(found.length, 1, 'a multi-region trail seen from every region is one row');
  assert.match(found[0].join(' '), /legacy-trail/);
});

const PUBLIC_CASES = {
  'a public bucket policy': (fx) => {
    fx['s3api_get-bucket-policy-status__legacy-site'] = { PolicyStatus: { IsPublic: true } };
  },
  'a public ACL grant': (fx) => {
    fx['s3api_get-bucket-acl__legacy-site'] = { Grants: [{ Grantee: { Type: 'Group', URI: 'http://acs.amazonaws.com/groups/global/AllUsers' }, Permission: 'READ' }] };
  },
  'an internet access point': (fx) => {
    fx['s3control_list-access-points'] = { AccessPointList: [{ Name: 'legacy-ap', Bucket: 'legacy-site', NetworkOrigin: 'Internet' }] };
  },
};
const blockOff = (fx) => {
  fx['s3control_get-public-access-block'] = { PublicAccessBlockConfiguration: { BlockPublicAcls: false, IgnorePublicAcls: false, BlockPublicPolicy: false, RestrictPublicBuckets: false } };
  fx['s3api_list-buckets'] = { Buckets: [{ Name: 'legacy-site' }] };
  fx['s3api_get-bucket-location__legacy-site'] = { LocationConstraint: 'eu-west-1' };
};
for (const [label, set] of Object.entries(PUBLIC_CASES)) {
  maybe(`(c) with the account block off, ${label} exits 1 (turning the block on would cut it)`, () => {
    const fx = baseFixtures();
    blockOff(fx);
    set(fx);
    const r = audited(fx);
    assert.equal(r.status, 1, r.stderr);
    assert.ok(rows(r.stdout).some((c) => c[0] === 'FAIL' && c[1] === 'public-access'), r.stdout);
  });
  maybe(`(c) with the account block fully on, ${label} is not a finding`, () => {
    const fx = baseFixtures();
    set(fx);
    fx['s3api_list-buckets'] = { Buckets: [{ Name: 'legacy-site' }] };
    fx['s3api_get-bucket-location__legacy-site'] = { LocationConstraint: 'eu-west-1' };
    const r = audited(fx);
    assert.equal(r.status, 0, r.stdout);
  });
}

maybe('(c) with the account block off and nothing public the run passes; a missing configuration counts as off', () => {
  const fx = baseFixtures();
  blockOff(fx);
  const clean = audited(fx);
  assert.equal(clean.status, 0, clean.stdout);

  const fx2 = baseFixtures();
  delete fx2['s3control_get-public-access-block'];
  fx2['s3api_list-buckets'] = { Buckets: [{ Name: 'legacy-site' }] };
  fx2['s3api_get-bucket-location__legacy-site'] = { LocationConstraint: 'eu-west-1' };
  fx2['s3api_get-bucket-policy-status__legacy-site'] = { PolicyStatus: { IsPublic: true } };
  const r = audited(fx2, undefined, {
    errors: { 's3control_get-public-access-block': 'An error occurred (NoSuchPublicAccessBlockConfiguration) when calling the GetPublicAccessBlock operation: The public access block configuration was not found' },
  });
  assert.equal(r.status, 1, r.stderr);
  assert.ok(rows(r.stdout).some((c) => c[1] === 'public-access'));
});

maybe('(c) a bucket with no policy (NoSuchBucketPolicy) is not an error and not a finding', () => {
  const fx = baseFixtures();
  blockOff(fx);
  const r = audited(fx, undefined, {
    errors: { 's3api_get-bucket-policy-status__legacy-site': 'An error occurred (NoSuchBucketPolicy) when calling the GetBucketPolicyStatus operation: The bucket policy does not exist' },
  });
  assert.equal(r.status, 0, r.stderr);
});

maybe('(c) an access point is found in any enabled region, not only the home region', () => {
  const fx = baseFixtures();
  blockOff(fx);
  fx[`s3control_list-access-points__${OUTSIDE}`] = { AccessPointList: [{ Name: 'legacy-ap-west', Bucket: 'legacy-site', NetworkOrigin: 'Internet' }] };
  const r = audited(fx);
  assert.equal(r.status, 1, r.stderr);
  const row = rows(r.stdout).find((c) => c[1] === 'public-access' && c.join(' ').includes('legacy-ap-west'));
  assert.ok(row, r.stdout);
  assert.equal(row[2], OUTSIDE);
});

maybe('(c) with the block not fully on, a bucket with ACLs enabled is a warning (object ACLs are not read); BucketOwnerEnforced is not', () => {
  const fx = baseFixtures();
  blockOff(fx);
  fx['s3api_list-buckets'] = { Buckets: [{ Name: 'legacy-site' }, { Name: 'legacy-enforced' }] };
  fx['s3api_get-bucket-location__legacy-enforced'] = { LocationConstraint: 'eu-west-1' };
  fx['s3api_get-bucket-ownership-controls__legacy-site'] = { OwnershipControls: { Rules: [{ ObjectOwnership: 'ObjectWriter' }] } };
  fx['s3api_get-bucket-ownership-controls__legacy-enforced'] = { OwnershipControls: { Rules: [{ ObjectOwnership: 'BucketOwnerEnforced' }] } };
  const r = audited(fx);
  assert.equal(r.status, 0, r.stderr);
  const w = rows(r.stdout).filter((c) => c[1] === 'acls-enabled');
  assert.equal(w.length, 1, r.stdout);
  assert.equal(w[0][0], 'WARN');
  assert.match(w[0].join(' '), /legacy-site/);
  assert.match(w[0].join(' '), /ObjectWriter/);
  // no ownership controls at all (the older default) means ACLs are on
  const fx2 = baseFixtures();
  blockOff(fx2);
  const none = audited(fx2, undefined, { errors: { 's3api_get-bucket-ownership-controls__legacy-site': 'An error occurred (OwnershipControlsNotFoundError) when calling the GetBucketOwnershipControls operation' } });
  assert.equal(none.status, 0, none.stderr);
  assert.ok(rows(none.stdout).some((c) => c[1] === 'acls-enabled'));
});

maybe('the current account-level block is always reported (INFO), so the owner can record it before changing it', () => {
  const full = audited(baseFixtures());
  const f = rows(full.stdout).find((c) => c[1] === 'account-block');
  assert.ok(f && f[0] === 'INFO');
  assert.match(f[4], /BlockPublicAcls=true IgnorePublicAcls=true BlockPublicPolicy=true RestrictPublicBuckets=true/);
  const fx = baseFixtures();
  fx['s3control_get-public-access-block'] = { PublicAccessBlockConfiguration: { BlockPublicAcls: true, IgnorePublicAcls: false, BlockPublicPolicy: true, RestrictPublicBuckets: false } };
  const part = rows(audited(fx).stdout).find((c) => c[1] === 'account-block');
  assert.match(part[4], /IgnorePublicAcls=false/);
  const none = audited(baseFixtures(), undefined, { errors: { 's3control_get-public-access-block': 'An error occurred (NoSuchPublicAccessBlockConfiguration) when calling the GetPublicAccessBlock operation' } });
  assert.match(rows(none.stdout).find((c) => c[1] === 'account-block')[4], /^none/);
});

maybe('--allowed-regions is validated and trimmed: a bad name exits 2 before any call; spaces around names are tolerated', () => {
  const bad = audited(baseFixtures(), ['--allowed-regions', 'eu-west-1,not a region']);
  assert.equal(bad.status, 2);
  assert.equal(bad.calls.length, 0);
  assert.equal(audited(baseFixtures(), ['--allowed-regions', 'eu-west-1, eu-central-1 ,us-east-1']).status, 0);
});

// ---- (d) IAM write rights ------------------------------------------------------------------------------------------------------------

function iamFixtures() {
  const fx = baseFixtures();
  fx['iam_get-account-authorization-details'] = {
    UserDetailList: [{ UserName: 'ci-user', Path: '/', Arn: `arn:aws:iam::${ACCOUNT}:user/ci-user` }],
    GroupDetailList: [{ GroupName: 'devs', Path: '/', Arn: `arn:aws:iam::${ACCOUNT}:group/devs` }],
    RoleDetailList: [
      { RoleName: 'legacy-admin', Path: '/', Arn: `arn:aws:iam::${ACCOUNT}:role/legacy-admin` },
      { RoleName: 'zuz-deploy', Path: '/', Arn: `arn:aws:iam::${ACCOUNT}:role/zuz-deploy` },
      { RoleName: 'AWSServiceRoleForSupport', Path: '/aws-service-role/support.amazonaws.com/', Arn: `arn:aws:iam::${ACCOUNT}:role/aws-service-role/support.amazonaws.com/AWSServiceRoleForSupport` },
    ],
  };
  fx['iam_simulate-principal-policy__legacy-admin'] = allowedResults(IAM_WRITE);
  fx['iam_simulate-principal-policy__legacy-admin__oaar'] = allowedResults(['iam:UpdateAssumeRolePolicy', 'iam:PutRolePolicy', 'iam:AttachRolePolicy', 'iam:DeleteRole']);
  fx['iam_simulate-principal-policy__ci-user'] = allowedResults(['iam:CreateAccessKey']);
  return fx;
}

maybe('(d) a legacy admin role holding iam:* is listed with the actions it holds, marked as able to change OrganizationAccountAccessRole; the run still exits 0', () => {
  const r = audited(iamFixtures());
  assert.equal(r.status, 0, r.stderr);
  const iam = rows(r.stdout).filter((c) => c[1] === 'iam-write');
  assert.ok(iam.every((c) => c[0] === 'WARN'), 'IAM write rows are warnings, not failures');
  const admin = iam.find((c) => c.join(' ').includes('role/legacy-admin'));
  assert.ok(admin, r.stdout);
  assert.match(admin.join(' '), /iam:CreateRole/);
  assert.match(admin.join(' '), /can-change-OrganizationAccountAccessRole=yes/);
  const user = iam.find((c) => c.join(' ').includes('user/ci-user'));
  assert.ok(user, r.stdout);
  assert.match(user.join(' '), /can-change-OrganizationAccountAccessRole=no/);
  assert.ok(!iam.some((c) => c.join(' ').includes('zuz-deploy')), 'a principal without IAM write rights is not listed');
  assert.ok(!iam.some((c) => c.join(' ').includes('aws-service-role')), 'service-linked roles are not listed');
  assert.ok(!iam.some((c) => c.join(' ').includes('group/devs')), 'a group without IAM write rights is not listed');
});

maybe('(d) groups are simulated too, and --strict turns the warning rows into a failing exit', () => {
  const fx = iamFixtures();
  fx['iam_simulate-principal-policy__devs'] = allowedResults(['iam:AttachRolePolicy']);
  const r = audited(fx);
  assert.equal(r.status, 0);
  assert.ok(rows(r.stdout).some((c) => c[1] === 'iam-write' && c.join(' ').includes('group/devs')));
  const strict = audited(fx, ['--allowed-regions', ALLOWED, '--strict']);
  assert.equal(strict.status, 1);
});

maybe('(d) a failing finding and a warning both print; the IAM rows are always listed', () => {
  const fx = iamFixtures();
  fx[`lambda_list-functions__${OUTSIDE}`] = { Functions: [{ FunctionName: 'legacy-etl' }] };
  const r = audited(fx);
  assert.equal(r.status, 1);
  const levels = new Set(rows(r.stdout).map((c) => c[0]));
  assert.ok(levels.has('FAIL') && levels.has('WARN'));
});

// ---- errors and --report -------------------------------------------------------------------------------------------------------------

maybe('a read error fails the run (exit 2), with or without --report, and is never taken for "no findings"', () => {
  const errors = { [`lambda_list-functions__${OUTSIDE}`]: 'An error occurred (AccessDeniedException) when calling the ListFunctions operation: denied' };
  const r = audited(baseFixtures(), undefined, { errors });
  assert.equal(r.status, 2);
  assert.match(r.stderr, /lambda list-functions/);
  const rep = audited(baseFixtures(), ['--allowed-regions', ALLOWED, '--report'], { errors });
  assert.equal(rep.status, 2);
});

maybe('a read error on the IAM listing fails the run', () => {
  const r = audited(baseFixtures(), undefined, { errors: { 'iam_get-account-authorization-details': 'An error occurred (AccessDenied) when calling the GetAccountAuthorizationDetails operation' } });
  assert.equal(r.status, 2);
});

maybe('--report prints every row and exits 0 even with failing findings', () => {
  const fx = iamFixtures();
  fx[`lambda_list-functions__${OUTSIDE}`] = { Functions: [{ FunctionName: 'legacy-etl' }] };
  const r = audited(fx, ['--allowed-regions', ALLOWED, '--report']);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(rows(r.stdout).some((c) => c[0] === 'FAIL'));
  assert.ok(rows(r.stdout).some((c) => c[0] === 'WARN'));
});

maybe('the allowed regions come only from the argument: the same fixture passes when its region is added to the list', () => {
  const fx = baseFixtures();
  fx[`lambda_list-functions__${OUTSIDE}`] = { Functions: [{ FunctionName: 'legacy-etl' }] };
  assert.equal(audited(fx).status, 1);
  assert.equal(audited(fx, ['--allowed-regions', `${ALLOWED},${OUTSIDE}`]).status, 0);
});

maybe('a malformed JSON answer, or an empty region list, exits 2 (never read as "no findings")', () => {
  const bad = (key, mk = baseFixtures) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-bad-'));
    try {
      const fx = mk();
      const stubDir = path.join(dir, 'stub');
      const bin = path.join(dir, 'bin');
      fs.mkdirSync(path.join(stubDir, 'fx'), { recursive: true });
      fs.mkdirSync(bin);
      for (const [k, v] of Object.entries(fx)) fs.writeFileSync(path.join(stubDir, 'fx', `${k}.json`), JSON.stringify(v));
      fs.writeFileSync(path.join(stubDir, 'fx', `${key}.json`), '{ this is not json');
      fs.writeFileSync(path.join(bin, 'aws'), `#!/usr/bin/env bash\n${AWS_STUB}`, { mode: 0o755 });
      return spawnSync('bash', [SCRIPT, '--allowed-regions', ALLOWED], { encoding: 'utf8', env: { PATH: `${bin}:${process.env.PATH}`, STUB: stubDir, HOME: dir } });
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  };
  for (const key of ['s3control_get-public-access-block', 'iam_get-account-authorization-details', 'ec2_describe-regions', 'sts_get-caller-identity', 'cloudtrail_describe-trails']) {
    assert.equal(bad(key).status, 2, key);
  }
  const fx = baseFixtures();
  fx['ec2_describe-regions'] = { Regions: [] };
  assert.equal(audited(fx).status, 2);
  // jq failures inside the ACL check, the ownership check and the IAM simulations
  const withBlockOff = () => {
    const f = baseFixtures();
    blockOff(f);
    return f;
  };
  assert.equal(bad('s3api_get-bucket-acl__legacy-site', withBlockOff).status, 2);
  assert.equal(bad('s3api_get-bucket-policy-status__legacy-site', withBlockOff).status, 2);
  assert.equal(bad('iam_simulate-principal-policy__legacy-admin', iamFixtures).status, 2);
  assert.equal(bad('iam_simulate-principal-policy__legacy-admin__oaar', iamFixtures).status, 2);
});

// ---- envs/prod's gate (the Terraform side: tests/prod-account-controls.tftest.hcl runs the plans) ---------------------------------------

test('envs/prod holds exactly one account-level S3 resource, the public-access block, behind manage_account_public_access_block', () => {
  const dir = path.dirname(PROD_MAIN);
  const tf = fs.readdirSync(dir).filter((f) => f.endsWith('.tf')).map((f) => fs.readFileSync(path.join(dir, f), 'utf8')).join('\n');
  const accountLevel = [...tf.matchAll(/^\s*resource\s+"(aws_s3_account_[a-z_]+|aws_s3control_[a-z_]+)"\s+"([^"]+)"/gm)].map((m) => `${m[1]}.${m[2]}`);
  assert.deepEqual(accountLevel, ['aws_s3_account_public_access_block.this']);
  const block = tf.match(/resource "aws_s3_account_public_access_block" "this" \{([\s\S]*?)\n\}/);
  assert.ok(block);
  assert.match(block[1], /count\s*=\s*var\.manage_account_public_access_block \? 1 : 0/);
  const variable = fs.readFileSync(path.join(dir, 'variables.tf'), 'utf8').match(/variable "manage_account_public_access_block" \{([\s\S]*?)\n\}/);
  assert.ok(variable);
  assert.match(variable[1], /default\s*=\s*false/);
  assert.match(variable[1], /legacy-account-audit/);
  // ZuZ's own buckets come from modules that carry their own bucket-level block, never from the account block.
  assert.match(tf, /module "logs_bucket" \{\s*source\s*=\s*"\.\.\/\.\.\/modules\/log-bucket"/);
  assert.match(tf, /module "web" \{\s*source\s*=\s*"\.\.\/\.\.\/modules\/cloudfront-waf"/);
});
