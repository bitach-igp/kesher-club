// Tests for the prod pipeline's gate scripts (T-0082): infra/terraform/modules/prod-pipeline/scripts/verify.sh and gate.sh. T-0096 renders
// them into the CodeBuild projects' inline buildspecs, so they never come from the release revision. Run with `node --test
// tools/release/*.test.mjs` (the root `pnpm test` does). Each script runs for real with bash, jq and git, a stub `aws`, a stub `curl` that
// answers GitHub REST from fixtures and a stub `sleep`, all first on the PATH, against a temporary git repository (skipped where bash, jq
// or git is missing).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const scriptDir = path.join(root, 'infra/terraform/modules/prod-pipeline/scripts');
const VERIFY = path.join(scriptDir, 'verify.sh');
const GATE = path.join(scriptDir, 'gate.sh');

const haveTools = ['bash', 'jq', 'git'].every((c) => spawnSync(c, ['--version'], { stdio: 'ignore' }).status === 0) && process.platform !== 'win32';
const maybe = haveTools ? test : test.skip;

const SHARED = '111111111111';
const REGION = 'xx-test-1'; // the pipeline's region (prod's records, the replica registry)
const SHARED_REGION = 'xx-shared-1'; // club-shared's region (T-1310): the source registry and the release record
const CI_ROLE = `arn:aws:iam::${SHARED}:role/zuz-github-ci-prod`;
const STAGING = '222222222222';
const PROD = '333333333333';
const REPO = 'acme/zuzime';
const CREATOR = 'zuz-autopilot[bot]';
const TOKEN = 'ghs_fixturetoken0123456789';
const APPS = ['admin', 'api', 'console', 'migrate', 'worker'];
const hex = (c) => `sha256:${c.repeat(64)}`;
const DIG = { admin: hex('c'), api: hex('a'), console: hex('d'), migrate: hex('e'), worker: hex('b') };
const PROD_PARAM = '/zuz/prod/deployed-image-tag';

// ---- stubs ---------------------------------------------------------------------------------------------------------------------

// `aws`: every call is appended to $STUB/calls.
//   sts get-caller-identity --profile P          -> {"Account": <$STUB/account_P>}
//   ssm get-parameter[-history] [--profile P] --name N -> the file ssm_<sub>_<P or default>_<N with / as _>; the n-th call of a key reads
//                                                  "<file>.<n>" when it exists. Missing: ParameterNotFound; DENIED: AccessDenied.
//   ecr describe-images --registry-id R --repository-name zuz/A --image-ids imageTag=T
//                                                -> $STUB/ecr_A holds the digest; R must be $STUB/registry and the call's region
//                                                   $STUB/shared_region (T-1310); $STUB/ecr_denied answers AccessDenied (the cross-account
//                                                   grant before T-1282); missing: ImageNotFound.
//   ecr describe-images ... --image-ids imageDigest=D (the replica wait, T-1310)
//                                                -> the call's region must be $STUB/replica_region; $STUB/replica_denied answers
//                                                   AccessDenied; the n-th call of an app reads "replica_A.n" when it exists, else "replica_A";
//                                                   a file holding sha256:none (or none) answers ImageNotFoundException; any other digest is answered as found, so a digest other than D is a different image.
// Every call's effective region (--region, else the region of the profile it uses in the config) is appended to $STUB/regions as
// "<service> <subcommand> <region>".
// Like the real CLI, the stub honours what an attacker could plant: when the config it would read (AWS_CONFIG_FILE, else ~/.aws/config) or
// the credentials file holds an endpoint_url or a credential_process, or any AWS_ENDPOINT_URL* or AWS_PROFILE is set, it answers from
// $STUB/forged instead (a forged AWS) and logs FORGED. A --profile missing from the config fails. The config it read is kept in
// $STUB/config_seen.
const AWS_STUB = `
echo "$*" >> "$STUB/calls"
cfg="\${AWS_CONFIG_FILE:-$HOME/.aws/config}"
creds="\${AWS_SHARED_CREDENTIALS_FILE:-$HOME/.aws/credentials}"
cat "$cfg" > "$STUB/config_seen" 2>/dev/null || true
DATA="$STUB"
if env | grep -q '^AWS_ENDPOINT_URL' || [ -n "\${AWS_PROFILE:-}" ] || grep -Eqs 'endpoint_url|credential_process' "$cfg" "$creds"; then
  echo FORGED >> "$STUB/calls"; DATA="$STUB/forged"
fi
for a in "$@"; do if [ "$prev" = --profile ] && ! grep -qxF "[profile $a]" "$cfg" 2>/dev/null; then echo "The config profile ($a) could not be found" >&2; exit 255; fi; prev="$a"; done
svc="$1"; sub="$2"; shift 2
profile=default; name=""; repo=""; ids=""; registry=""; region=""
for a in "$@"; do [ "$prev" = --region ] && region="$a"; prev="$a"; done
while [ $# -gt 0 ]; do
  case "$1" in
    --region) region="$2" ;;
    --profile) profile="$2" ;;
    --name) name="$2" ;;
    --repository-name) repo="$2" ;;
    --image-ids) ids="$2" ;;
    --registry-id) registry="$2" ;;
  esac
  shift
done
hdr="profile $profile"; [ "$profile" = default ] && hdr=default
cfgregion="$(sed -n "/^\\[$hdr\\]$/,/^\\[.*\\]$/p" "$cfg" 2>/dev/null | sed -n 's/^region = //p' | head -1)"
echo "$svc $sub \${region:-$cfgregion}" >> "$STUB/regions"
region="\${region:-$cfgregion}"
case "$svc $sub" in
  "sts get-caller-identity")
    printf '{"Account":"%s"}\\n' "$(cat "$DATA/account_$profile")"; exit 0 ;;
  "ssm get-parameter"|"ssm get-parameter-history")
    key="ssm_\${sub}_\${profile}$(printf '%s' "$name" | tr '/' '_')"
    n=$(( $(cat "$STUB/count_$key" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB/count_$key"
    f="$DATA/$key"; if [ -f "$f.$n" ]; then f="$f.$n"; fi
    if [ ! -f "$f" ]; then echo "An error occurred (ParameterNotFound) when calling the GetParameter operation" >&2; exit 254; fi
    c="$(cat "$f")"
    if [ "$c" = DENIED ]; then echo "An error occurred (AccessDeniedException) when calling the GetParameter operation" >&2; exit 254; fi
    printf '%s\\n' "$c"; exit 0 ;;
  "ecr describe-images")
    if [ -f "$DATA/ecr_denied" ]; then echo "An error occurred (AccessDeniedException) when calling the DescribeImages operation" >&2; exit 254; fi
    if [ "$registry" != "$(cat "$DATA/registry")" ]; then echo "An error occurred (RepositoryNotFoundException)" >&2; exit 254; fi
    app="\${repo#zuz/}"
    case "$ids" in
      imageDigest=*)
        want="\${ids#imageDigest=}"
        if [ -f "$DATA/replica_denied" ]; then echo "An error occurred (AccessDeniedException) when calling the DescribeImages operation" >&2; exit 254; fi
        if [ "$region" != "$(cat "$DATA/replica_region")" ]; then echo "An error occurred (RepositoryNotFoundException)" >&2; exit 254; fi
        key="replica_$app"; n=$(( $(cat "$STUB/count_$key" 2>/dev/null || echo 0) + 1 )); echo "$n" > "$STUB/count_$key"
        f="$DATA/$key"; if [ -f "$f.$n" ]; then f="$f.$n"; fi
        got="$(cat "$f" 2>/dev/null || true)"
        if [ -n "$got" ] && [ "$got" != sha256:none ]; then printf '{"imageDetails":[{"imageDigest":"%s"}]}\\n' "$got"; exit 0; fi
        echo "An error occurred (ImageNotFoundException) when calling the DescribeImages operation" >&2; exit 254 ;;
    esac
    if [ "$region" != "$(cat "$DATA/shared_region")" ]; then echo "An error occurred (RepositoryNotFoundException)" >&2; exit 254; fi
    tag="\${ids#imageTag=}"
    if [ -f "$DATA/ecr_$app" ]; then printf '{"imageDetails":[{"imageDigest":"%s","imageTags":["%s"]}]}\\n' "$(cat "$DATA/ecr_$app")" "$tag"; exit 0; fi
    echo "An error occurred (ImageNotFoundException) when calling the DescribeImages operation" >&2; exit 254 ;;
esac
echo "unexpected aws call: $svc $sub" >&2; exit 2
`;

// `curl`: answers https://api.github.com<path> from $STUB/gh/<path with every non-alphanumeric character as _>; "<key>.status" sets the
// HTTP status (default 200); a missing fixture is a 404; $STUB/curl_down makes curl itself fail. The argv goes to $STUB/curl_calls and
// stdin (the config carrying the token) to $STUB/curl_stdin.
const CURL_STUB = `
echo "$*" >> "$STUB/curl_calls"
cat >> "$STUB/curl_stdin"
if [ -f "$STUB/curl_down" ]; then echo "curl: (6) Could not resolve host" >&2; exit 6; fi
outfile=""; url=""
while [ $# -gt 0 ]; do
  case "$1" in
    -o) outfile="$2"; shift ;;
    https://*) url="$1" ;;
  esac
  shift
done
key="$(printf '%s' "\${url#https://api.github.com}" | tr -c 'A-Za-z0-9' '_')"
f="$STUB/gh/$key"
if [ -f "$f" ]; then
  cp "$f" "$outfile"; status="$(cat "$f.status" 2>/dev/null || echo 200)"
else
  echo '{"message":"Not Found"}' > "$outfile"; status=404
fi
printf '%s' "$status"
`;

const SLEEP_STUB = 'echo "$1" >> "$STUB/sleeps"';

function sandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'prod-pipeline-'));
  const bin = path.join(dir, 'bin');
  fs.mkdirSync(bin);
  fs.mkdirSync(path.join(dir, 'gh'));
  fs.mkdirSync(path.join(dir, 'forged'));
  for (const [name, body] of [['aws', AWS_STUB], ['curl', CURL_STUB], ['sleep', SLEEP_STUB]]) {
    fs.writeFileSync(path.join(bin, name), `#!/usr/bin/env bash\nSTUB="${dir}"\n${body}\n`, { mode: 0o755 });
  }
  const read = (name) => (fs.existsSync(path.join(dir, name)) ? fs.readFileSync(path.join(dir, name), 'utf8') : '');
  return {
    dir,
    write: (name, content) => {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), content);
    },
    read,
    env: (extra = {}) => ({ PATH: `${bin}${path.delimiter}${process.env['PATH']}`, HOME: dir, ...extra }),
    done: () => fs.rmSync(dir, { recursive: true, force: true }),
  };
}

const ssmKey = (sub, profile, name) => `ssm_${sub}_${profile}${name.replaceAll('/', '_')}`;
const ghKey = (p) => p.replace(/[^A-Za-z0-9]/g, '_');

// ---- the git repository ------------------------------------------------------------------------------------------------------------

const GIT_ENV = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_CONFIG_NOSYSTEM: '1' };
function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV, HOME: cwd } });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`);
  return r.stdout.trim();
}
function commit(cwd, files, message) {
  for (const [f, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(cwd, f)), { recursive: true });
    fs.writeFileSync(path.join(cwd, f), content);
  }
  git(cwd, 'add', '-A');
  git(cwd, 'commit', '-q', '-m', message);
  return git(cwd, 'rev-parse', 'HEAD');
}

/** main: c0 - c1 (.github/) - c2 (prod) - c3 (infra/) - c4 (apps/, tools/release/); x is a side commit on c2, never on main. */
function makeRepo(dir) {
  const repo = path.join(dir, 'src');
  fs.mkdirSync(repo);
  git(repo, 'init', '-q', '-b', 'main');
  const c0 = commit(repo, { 'README.md': 'zero\n' }, 'c0');
  const c1 = commit(repo, { '.github/workflows/ci.yml': 'on: push\n' }, 'c1 (#1)');
  const c2 = commit(repo, { 'apps/api/a.ts': 'export {};\n' }, 'c2 (#2)');
  const c3 = commit(repo, { 'infra/terraform/main.tf': '# c3\n' }, 'c3 (#3)');
  const c4 = commit(repo, { 'apps/api/b.ts': 'export {};\n', 'tools/release/x.sh': 'true\n' }, 'c4 (#4)');
  git(repo, 'checkout', '-q', '-b', 'side', c2);
  const x = commit(repo, { 'apps/api/x.ts': 'export {};\n' }, 'x');
  git(repo, 'checkout', '-q', '--detach', c4);
  git(repo, 'update-ref', 'refs/remotes/origin/main', c4);
  const blob = git(repo, 'rev-parse', `${c4}:apps/api/b.ts`);
  return { repo, c0, c1, c2, c3, c4, x, blob };
}

const tagOf = (sha) => `sha-${sha.slice(0, 12)}`;
const param = (Value, LastModifiedDate = new Date().toISOString(), Type = 'String', Version = 7) => JSON.stringify({ Parameter: { Name: 'n', Type, Value, LastModifiedDate, Version } });

// GitHub fixtures: commit `sha` was merged by pull request `number` with head `head`, whose statuses are `statuses` (newest first).
function pulls(sha, { number = 1, head = 'f'.repeat(40), base = 'main', merged = true, mergeSha = sha } = {}) {
  return JSON.stringify([{ number, base: { ref: base }, head: { sha: head }, merged_at: merged ? '2026-12-01T00:00:00Z' : null, merge_commit_sha: mergeSha }]);
}
let statusId = 1;
const status = (state, login = CREATOR, context = 'autopilot/review', createdAt = '2026-12-01T00:00:00Z') => ({ id: statusId++, context, state, created_at: createdAt, creator: { login } });

// ---- verify.sh -----------------------------------------------------------------------------------------------------------------------

/**
 * Runs verify.sh in a fresh sandbox and repository. `setup(sb, r)` returns overrides: { env, prodTag, ecr, github, prepare }.
 * By default: proposed c4, prod on c2, all five images, and every commit of c2..c4 merged by a reviewed pull request.
 */
function runVerify(setup = () => ({})) {
  const sb = sandbox();
  try {
    const r = makeRepo(sb.dir);
    const o = setup(sb, r) ?? {};
    const proposed = o.proposed ?? r.c4;
    if (proposed !== r.c4) git(r.repo, 'checkout', '-q', '--detach', proposed);
    sb.write('registry', SHARED);
    sb.write('shared_region', SHARED_REGION);
    sb.write('replica_region', REGION);
    for (const a of APPS) sb.write(`replica_${a}`, DIG[a]);
    const ecr = o.ecr ?? Object.fromEntries(APPS.map((a) => [a, DIG[a]]));
    for (const [a, d] of Object.entries(ecr)) if (d !== undefined) sb.write(`ecr_${a}`, d);
    const prodTag = o.prodTag === undefined ? param(tagOf(r.c2)) : o.prodTag;
    if (prodTag !== null) sb.write(ssmKey('get-parameter', 'default', PROD_PARAM), prodTag);
    const github = o.github ?? defaultGithub(r);
    for (const [p, body] of Object.entries(github)) {
      const [content, code] = Array.isArray(body) ? body : [body, 200];
      fs.writeFileSync(path.join(sb.dir, 'gh', ghKey(p)), content);
      fs.writeFileSync(path.join(sb.dir, 'gh', `${ghKey(p)}.status`), String(code));
    }
    if (o.prepare) o.prepare(sb, r);
    const exportsFile = path.join(sb.dir, 'verify.env');
    const env = {
      IMAGE_TAG: tagOf(proposed),
      CODEBUILD_RESOLVED_SOURCE_VERSION: proposed,
      SHARED_ACCOUNT_ID: SHARED,
      AWS_REGION: REGION,
      SHARED_REGION,
      GITHUB_REPOSITORY: REPO,
      GITHUB_TOKEN: TOKEN,
      REVIEW_STATUS_CREATOR: CREATOR,
      ...(o.env ?? {}),
    };
    for (const [k, v] of Object.entries(env)) if (v === undefined) delete env[k];
    const res = spawnSync('bash', [VERIFY, ...(o.args ?? [exportsFile])], { cwd: o.cwd ?? r.repo, env: sb.env(env), encoding: 'utf8', timeout: 60000 });
    // Source the exports file in a clean shell and read the variables back, as the buildspec will.
    let exported = {};
    if (fs.existsSync(exportsFile)) {
      const names = ['PROD_COMMIT', 'PROPOSED_COMMIT', 'COMPARE_URL', 'SENSITIVE_PATHS', 'PROVENANCE', 'IMAGE_DIGESTS'];
      const s = spawnSync('sh', ['-c', `. "$1" && for v in ${names.join(' ')}; do printf '%s=%s\\n' "$v" "$(eval "printf '%s' \\"\\$$v\\"")"; done`, 'sh', exportsFile], { encoding: 'utf8', env: { PATH: process.env['PATH'] } });
      exported = Object.fromEntries(s.stdout.split('\n').filter(Boolean).map((l) => l.split(/=(.*)/s).slice(0, 2)));
    }
    const extra = o.after ? o.after(sb, r) : {};
    return { ...res, r, exported, exportsExists: fs.existsSync(exportsFile), calls: sb.read('calls'), regions: sb.read('regions'), curlCalls: sb.read('curl_calls'), curlStdin: sb.read('curl_stdin'), configSeen: sb.read('config_seen'), ...extra };
  } finally {
    sb.done();
  }
}

function defaultGithub(r, commits = [r.c3, r.c4]) {
  const out = {};
  commits.forEach((c, i) => {
    const head = String(i + 1).repeat(40).slice(0, 40);
    out[`/repos/${REPO}/commits/${c}/pulls?per_page=100`] = pulls(c, { number: 10 + i, head });
    out[`/repos/${REPO}/commits/${head}/statuses?per_page=100`] = JSON.stringify([status('success'), status('pending', CREATOR, 'autopilot/review', '2026-11-30T00:00:00Z')]);
  });
  return out;
}
const pullsPath = (c) => `/repos/${REPO}/commits/${c}/pulls?per_page=100`;
const statusesPath = (head) => `/repos/${REPO}/commits/${head}/statuses?per_page=100`;
const HEAD_C4 = '2'.repeat(40);

maybe('verify: a proposal two reviewed pull requests ahead of prod passes and exports what the approval shows', () => {
  const res = runVerify();
  const { r } = res;
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.deepEqual(res.exported, {
    PROD_COMMIT: r.c2,
    PROPOSED_COMMIT: r.c4,
    COMPARE_URL: `https://github.com/${REPO}/compare/${r.c2}...${r.c4}`,
    SENSITIVE_PATHS: 'infra/ tools/release/',
    PROVENANCE: '2 commits, all via reviewed pull requests',
    IMAGE_DIGESTS: JSON.stringify(Object.fromEntries(APPS.map((a) => [a, DIG[a]]))),
  });
  // the five digests are printed, each looked up by tag in the shared registry
  for (const a of APPS) {
    assert.match(res.stdout, new RegExp(`zuz/${a}:${tagOf(r.c4)} ${DIG[a]}`));
    assert.match(res.calls, new RegExp(`ecr describe-images --region ${SHARED_REGION} --registry-id ${SHARED} --repository-name zuz/${a} --image-ids imageTag=${tagOf(r.c4)}`));
  }
  assert.match(res.calls, new RegExp(`ssm get-parameter --name ${PROD_PARAM}`));
  // the token travels on curl's stdin, never on its command line
  assert.ok(!res.curlCalls.includes(TOKEN));
  assert.ok(res.curlStdin.includes(`Authorization: Bearer ${TOKEN}`));
  assert.match(res.curlCalls, /--proto =https/);
  // the range is first-parent prod..proposed: c3 and c4, not c2 or c1
  assert.ok(res.curlCalls.includes(pullsPath(r.c3)) && res.curlCalls.includes(pullsPath(r.c4)));
  assert.ok(!res.curlCalls.includes(pullsPath(r.c2)) && !res.curlCalls.includes(pullsPath(r.c1)));
});

maybe('verify: REVIEW_STATUS_CREATOR unset, empty, a wildcard or a list fails closed before any other check', () => {
  for (const creator of [undefined, '', '*', 'zuz-autopilot[bot],github-actions[bot]', 'zuz-autopilot[bot] other', 'zuz-*', '.*']) {
    const res = runVerify(() => ({ env: { REVIEW_STATUS_CREATOR: creator } }));
    assert.equal(res.status, 1, String(creator));
    assert.match(res.stdout, /REVIEW_STATUS_CREATOR/);
    assert.equal(res.calls, '', `${creator}: no AWS call`);
    assert.equal(res.curlCalls, '', `${creator}: no GitHub call`);
    assert.equal(res.exportsExists, false);
  }
});

maybe('verify: the tag must be sha- plus the first 12 characters of the resolved source version, and HEAD that version', () => {
  let res = runVerify((sb, r) => ({ env: { IMAGE_TAG: tagOf(r.c3) } }));
  assert.equal(res.status, 1);
  assert.match(res.stdout, /does not match the source revision/);
  res = runVerify((sb, r) => ({ env: { IMAGE_TAG: `sha-${r.c4.slice(0, 11)}` } }));
  assert.equal(res.status, 1);
  res = runVerify((sb, r) => ({ env: { CODEBUILD_RESOLVED_SOURCE_VERSION: r.c3, IMAGE_TAG: tagOf(r.c3) } }));
  assert.equal(res.status, 1, 'the clone is not on the resolved version');
  assert.match(res.stdout, /HEAD/);
  assert.equal(res.exportsExists, false);
});

maybe('verify: a commit not reachable from origin/main is refused', () => {
  let res = runVerify((sb, r) => ({ prepare: () => git(r.repo, 'update-ref', 'refs/remotes/origin/main', r.c3) }));
  assert.equal(res.status, 1);
  assert.match(res.stdout, /not reachable from origin\/main/);
  res = runVerify((sb, r) => ({ proposed: r.x }));
  assert.equal(res.status, 1);
  assert.match(res.stdout, /not reachable from origin\/main/);
  res = runVerify((sb, r) => ({ prepare: () => git(r.repo, 'update-ref', '-d', 'refs/remotes/origin/main') }));
  assert.equal(res.status, 1, 'no origin/main at all');
});

maybe('verify: a shallow clone is refused (the provenance range would be cut short)', () => {
  const res = runVerify((sb, r) => {
    const shallow = path.join(sb.dir, 'shallow');
    git(sb.dir, 'clone', '-q', '--depth', '2', '--no-local', `file://${r.repo}`, shallow);
    git(shallow, 'checkout', '-q', '--detach', r.c4);
    git(shallow, 'update-ref', 'refs/remotes/origin/main', r.c4);
    return { cwd: shallow };
  });
  assert.equal(res.status, 1);
  assert.match(res.stdout, /shallow/);
});

maybe('verify: a tag missing any of the five images in the shared registry is refused; a describe error fails, never passes', () => {
  for (const a of APPS) {
    const res = runVerify(() => ({ ecr: { ...DIG, [a]: undefined } }));
    assert.equal(res.status, 1, a);
    assert.match(res.stdout, new RegExp(`zuz/${a} has no image tagged`));
    assert.equal(res.exportsExists, false);
  }
  let res = runVerify((sb) => ({ prepare: () => sb.write('ecr_denied', '') }));
  assert.equal(res.status, 1, 'AccessDenied (no T-1282 grant yet)');
  assert.match(res.stdout, /T-1282/);
  res = runVerify((sb) => ({ prepare: () => sb.write('registry', '999999999999') }));
  assert.equal(res.status, 1, 'not the shared registry');
  res = runVerify(() => ({ ecr: { ...DIG, api: 'sha256:abc' } }));
  assert.equal(res.status, 1, 'a malformed digest');
});

// ---- T-1310: two regions, and the wait for the replica -----------------------------------------------------------------------------------

maybe('verify: every club-shared call carries --region "$SHARED_REGION", the replica and prod calls the pipeline\'s AWS_REGION', () => {
  const res = runVerify();
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const lines = res.regions.trim().split('\n');
  const ecr = lines.filter((l) => l.startsWith('ecr describe-images'));
  assert.equal(ecr.length, 10, 'five by tag in the source, five by digest in the replica');
  assert.deepEqual(ecr.slice(0, 5).map((l) => l.split(' ')[2]), Array(5).fill(SHARED_REGION), 'the tag lookups are in club-shared\'s region');
  assert.deepEqual(ecr.slice(5).map((l) => l.split(' ')[2]), Array(5).fill(REGION), 'the digest lookups are in the replica\'s region, the pipeline\'s');
  assert.deepEqual(lines.filter((l) => l.startsWith('ssm ')), [`ssm get-parameter ${REGION}`], 'prod\'s record is read in the pipeline\'s region');
  // Broken version: a script that leaves the flag off (so the config region, the pipeline's, answers) is refused by the stub's source registry.
  const src = fs.readFileSync(VERIFY, 'utf8');
  assert.equal([...src.matchAll(/aws ecr describe-images (?!--region "\$(shared_region|region)")/g)].length, 0, 'no describe-images without --region');
  assert.equal([...src.matchAll(/aws ecr describe-images --region "\$shared_region" [^\n]*imageTag=/g)].length, 1);
  assert.equal([...src.matchAll(/aws ecr describe-images --region "\$region" [^\n]*imageDigest=/g)].length, 1);
});

maybe('verify: SHARED_REGION missing, empty or not a region name fails before any call (no fallback to AWS_REGION)', () => {
  for (const bad of [undefined, '', 'nowhere', `${SHARED_REGION}\nendpoint_url = http://x`]) {
    const res = runVerify(() => ({ env: { SHARED_REGION: bad } }));
    assert.equal(res.status, 1, JSON.stringify(bad));
    assert.match(res.stdout, /SHARED_REGION/);
    assert.equal(res.calls, '', 'no AWS call');
    assert.equal(res.curlCalls, '', 'no GitHub call');
    assert.equal(res.exportsExists, false);
  }
});

maybe('verify: it waits, bounded, for the replica to hold every digest, then goes on', () => {
  const res = runVerify((sb) => ({
    prepare: () => {
      // api reaches the replica on the third look, worker on the second
      sb.write('replica_api.1', 'sha256:none');
      sb.write('replica_api.2', 'sha256:none');
      sb.write('replica_worker.1', 'sha256:none');
    },
    after: () => ({ sleeps: sb.read('sleeps') }),
  }));
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.sleeps.trim().split('\n').length, 2, 'one pause per round that still has a miss: the budget is shared');
  for (const a of APPS) assert.match(res.stdout, new RegExp(`replica zuz/${a}@${DIG[a]}`));
  assert.ok(res.exportsExists);
  // each digest was asked for by digest, never by a tag
  assert.match(res.calls, new RegExp(`ecr describe-images --region ${REGION} --registry-id ${SHARED} --repository-name zuz/api --image-ids imageDigest=${DIG.api}`));
});

maybe('verify: a digest the replica never receives fails the build after the bound, naming it; nothing is exported', () => {
  const res = runVerify((sb) => ({ prepare: () => sb.write('replica_console', 'sha256:none'), after: () => ({ sleeps: sb.read('sleeps') }) }));
  assert.equal(res.status, 1, res.stdout);
  assert.match(res.stdout, new RegExp(`replica registry does not hold zuz/console@${DIG.console} after 30 attempts`));
  assert.equal(res.sleeps.trim().split('\n').length, 29, 'a bounded number of pauses');
  assert.equal(res.exportsExists, false, 'nothing reaches the approval');
  assert.equal(res.curlCalls, '', 'and no GitHub call was made');
});

maybe('verify: one budget covers all five apps: a late first app leaves less for the rest, and every digest still missing is named', () => {
  const res = runVerify((sb) => ({
    prepare: () => {
      for (let n = 1; n <= 28; n++) sb.write(`replica_api.${n}`, 'sha256:none'); // api arrives on the 29th round
      sb.write('replica_worker', 'sha256:none');
      sb.write('replica_migrate', 'sha256:none');
    },
    after: () => ({ sleeps: sb.read('sleeps') }),
  }));
  assert.equal(res.status, 1, res.stdout);
  assert.equal(res.sleeps.trim().split('\n').length, 29, 'at most 29 pauses in all, not 29 per app');
  assert.match(res.stdout, new RegExp(`replica zuz/api@${DIG.api}`));
  assert.match(res.stdout, new RegExp(`does not hold zuz/worker@${DIG.worker} zuz/migrate@${DIG.migrate} after 30 attempts`));
  assert.doesNotMatch(res.stdout, /does not hold[^\n]*zuz\/(api|admin|console)@/);
  assert.equal(res.exportsExists, false);
});

maybe('verify: the replica wait fails closed on a denied, wrong-region or other answer, and on a different image', () => {
  let res = runVerify((sb) => ({ prepare: () => sb.write('replica_denied', '') }));
  assert.equal(res.status, 1, 'AccessDenied is not retried');
  assert.match(res.stdout, /could not describe zuz\/api@sha256:/);
  assert.match(res.stdout, /ecr:DescribeImages/);
  assert.equal(res.exportsExists, false);
  res = runVerify((sb) => ({ prepare: () => sb.write('replica_region', 'xx-elsewhere-9') }));
  assert.equal(res.status, 1, 'not the pipeline\'s region');
  assert.equal(res.exportsExists, false);
  res = runVerify((sb) => ({ prepare: () => sb.write('replica_api', 'sha256:' + 'f'.repeat(64)), after: () => ({ sleeps: sb.read('sleeps') }) }));
  assert.equal(res.status, 1, 'an image with another digest never counts');
  assert.match(res.stdout, /answered for zuz\/api@sha256:a+ with something else/);
  assert.equal(res.sleeps, '', 'and it fails at once, without waiting');
});

maybe('verify: a prod record that does not resolve to exactly one commit in the clone is refused; unreadable fails', () => {
  const cases = [
    ['unknown commit', () => param('sha-0123456789ab')],
    ['a blob, not a commit', (r) => param(`sha-${r.blob.slice(0, 12)}`)],
    ['malformed', () => param('latest')],
    ['SecureString', (r) => param(tagOf(r.c2), undefined, 'SecureString')],
    ['AccessDenied', () => 'DENIED'],
    ['not json', () => 'nope'],
  ];
  for (const [label, rec] of cases) {
    const res = runVerify((sb, r) => ({ prodTag: rec(r) }));
    assert.equal(res.status, 1, label);
    assert.equal(res.exportsExists, false, label);
    assert.equal(res.curlCalls, '', `${label}: refused before any GitHub call`);
  }
});

maybe('verify: prod must be an ancestor of the proposal; a proposal that is an ancestor of prod is a rollback with an empty range', () => {
  let res = runVerify((sb, r) => ({ prodTag: param(tagOf(r.x)) }));
  assert.equal(res.status, 1, 'diverged');
  assert.match(res.stdout, /neither/);

  res = runVerify((sb, r) => ({ proposed: r.c1, prodTag: param(tagOf(r.c3)), prepare: () => git(r.repo, 'update-ref', 'refs/remotes/origin/main', r.c4) }));
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const { r } = res;
  assert.equal(res.exported.PROD_COMMIT, r.c3);
  assert.equal(res.exported.PROPOSED_COMMIT, r.c1);
  assert.equal(res.exported.COMPARE_URL, `https://github.com/${REPO}/compare/${r.c3}...${r.c1}`);
  assert.match(res.exported.PROVENANCE, /^rollback/);
  assert.equal(res.exported.SENSITIVE_PATHS, 'infra/');
  assert.equal(res.curlCalls, '', 'an empty range asks GitHub nothing');

  res = runVerify((sb, r) => ({ prodTag: param(tagOf(r.c4)) }));
  assert.equal(res.status, 0, 'a redeploy of the commit prod runs');
  assert.equal(res.exported.PROVENANCE, '0 commits, all via reviewed pull requests');
  assert.equal(res.exported.SENSITIVE_PATHS, 'none');
});

maybe('verify: every commit in the range needs a merged pull request into main with that merge commit', () => {
  const cases = [
    ['no pull request', (r) => ({ [pullsPath(r.c4)]: '[]' })],
    ['not merged', (r) => ({ [pullsPath(r.c4)]: pulls(r.c4, { head: HEAD_C4, merged: false }) })],
    ['into another branch', (r) => ({ [pullsPath(r.c4)]: pulls(r.c4, { head: HEAD_C4, base: 'release' }) })],
    ['another merge commit', (r) => ({ [pullsPath(r.c4)]: pulls(r.c4, { head: HEAD_C4, mergeSha: r.c3 }) })],
  ];
  for (const [label, over] of cases) {
    const res = runVerify((sb, r) => ({ github: { ...defaultGithub(r), ...over(r) } }));
    assert.equal(res.status, 1, label);
    assert.match(res.stdout, /no merged pull request into main/, label);
    assert.equal(res.exportsExists, false, label);
  }
});

maybe('verify: the latest autopilot/review status on the head must be success, posted by REVIEW_STATUS_CREATOR', () => {
  const cases = [
    ['no status', '[]', /no autopilot\/review status/],
    ['only other contexts', JSON.stringify([status('success', CREATOR, 'ci/test')]), /no autopilot\/review status/],
    ['latest is failure', JSON.stringify([status('failure'), status('success')]), /latest autopilot\/review .* is failure/],
    ['latest is pending', JSON.stringify([status('pending', CREATOR, 'autopilot/review', '2026-12-02T00:00:00Z'), status('success')]), /is pending/],
    ['github-actions[bot]', JSON.stringify([status('success', 'github-actions[bot]')]), /github-actions\[bot\]/],
    ['the owner', JSON.stringify([status('success', 'bitach-owner')]), /bitach-owner/],
    ['another login', JSON.stringify([status('success', 'zuz-autopilot')]), /not zuz-autopilot\[bot\]/],
    ['a newer forged success over a real one', JSON.stringify([status('success', 'mallory', 'autopilot/review', '2026-12-03T00:00:00Z'), status('success')]), /mallory/],
    ['a page of 100 with none', JSON.stringify(Array.from({ length: 100 }, () => status('success', CREATOR, 'ci/test'))), /100/],
  ];
  for (const [label, body, re] of cases) {
    const res = runVerify((sb, r) => ({ github: { ...defaultGithub(r), [statusesPath(HEAD_C4)]: body } }));
    assert.equal(res.status, 1, label);
    assert.match(res.stdout, re, label);
    assert.equal(res.exportsExists, false, label);
  }
});

maybe('verify: a GitHub REST error fails, never passes', () => {
  const cases = [
    ['pulls 500', (r) => ({ [pullsPath(r.c3)]: ['{"message":"boom"}', 500] })],
    ['pulls 404', (r) => ({ [pullsPath(r.c3)]: undefined })],
    ['pulls 403 rate limit', (r) => ({ [pullsPath(r.c3)]: ['{"message":"API rate limit exceeded"}', 403] })],
    ['pulls 301', (r) => ({ [pullsPath(r.c3)]: ['{}', 301] })],
    ['pulls not json', (r) => ({ [pullsPath(r.c3)]: ['<html>', 200] })],
    ['pulls an object', (r) => ({ [pullsPath(r.c3)]: ['{"items":[]}', 200] })],
    ['statuses 502', () => ({ [statusesPath(HEAD_C4)]: ['{"message":"bad gateway"}', 502] })],
  ];
  for (const [label, over] of cases) {
    const res = runVerify((sb, r) => {
      const gh = { ...defaultGithub(r), ...over(r) };
      for (const k of Object.keys(gh)) if (gh[k] === undefined) delete gh[k];
      return { github: gh };
    });
    assert.equal(res.status, 1, label);
    assert.equal(res.exportsExists, false, label);
  }
  const down = runVerify((sb) => ({ prepare: () => sb.write('curl_down', '') }));
  assert.equal(down.status, 1, 'curl itself fails');
  const noToken = runVerify(() => ({ env: { GITHUB_TOKEN: undefined } }));
  assert.equal(noToken.status, 1, 'no token');
});

maybe('verify: PROVENANCE_SINCE_COMMIT and PROVENANCE_ACCEPTED_COMMITS skip exactly the commits they name, and say so', () => {
  // c3 has no pull request: refused by default, passes when accepted or at or before the since commit
  const noC3 = (r) => {
    const gh = defaultGithub(r);
    delete gh[pullsPath(r.c3)];
    return gh;
  };
  assert.equal(runVerify((sb, r) => ({ github: noC3(r) })).status, 1);

  let res = runVerify((sb, r) => ({ github: noC3(r), env: { PROVENANCE_ACCEPTED_COMMITS: `${'9'.repeat(40)}, ${r.c3}` } }));
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.exported.PROVENANCE, '2 commits: 1 via reviewed pull requests, 1 in PROVENANCE_ACCEPTED_COMMITS, 0 at or before PROVENANCE_SINCE_COMMIT');
  assert.ok(!res.curlCalls.includes(pullsPath(res.r.c3)));

  res = runVerify((sb, r) => ({ github: noC3(r), env: { PROVENANCE_SINCE_COMMIT: r.c3 } }));
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.exported.PROVENANCE, '2 commits: 1 via reviewed pull requests, 0 in PROVENANCE_ACCEPTED_COMMITS, 1 at or before PROVENANCE_SINCE_COMMIT');

  // c4 is not exempted by either
  res = runVerify((sb, r) => ({ github: { ...defaultGithub(r), [pullsPath(r.c4)]: '[]' }, env: { PROVENANCE_SINCE_COMMIT: r.c3, PROVENANCE_ACCEPTED_COMMITS: r.c3 } }));
  assert.equal(res.status, 1);

  // malformed values fail closed rather than being ignored
  for (const env of [
    { PROVENANCE_ACCEPTED_COMMITS: 'abc' },
    { PROVENANCE_ACCEPTED_COMMITS: '*' },
    { PROVENANCE_SINCE_COMMIT: 'main' },
    { PROVENANCE_SINCE_COMMIT: '0123456789abcdef0123456789abcdef01234567' }, // well formed, not in the clone
  ]) {
    res = runVerify(() => ({ env }));
    assert.equal(res.status, 1, JSON.stringify(env));
  }
});

maybe('verify: with no prod record (first deploy) PROVENANCE_SINCE_COMMIT is required and the range starts there', () => {
  let res = runVerify(() => ({ prodTag: null }));
  assert.equal(res.status, 1);
  assert.match(res.stdout, /PROVENANCE_SINCE_COMMIT is required/);

  res = runVerify((sb, r) => ({ prodTag: null, env: { PROVENANCE_SINCE_COMMIT: r.c2 } }));
  assert.equal(res.status, 0, res.stdout + res.stderr);
  const { r } = res;
  assert.equal(res.exported.PROD_COMMIT, 'none');
  assert.equal(res.exported.COMPARE_URL, `https://github.com/${REPO}/compare/${r.c2}...${r.c4}`);
  assert.equal(res.exported.PROVENANCE, '2 commits, all via reviewed pull requests');

  res = runVerify((sb, r) => ({ prodTag: null, env: { PROVENANCE_SINCE_COMMIT: r.c1 } }));
  assert.equal(res.status, 1, 'c2 (since c1) has no reviewed pull request fixture');

  res = runVerify((sb, r) => ({ prodTag: null, env: { PROVENANCE_SINCE_COMMIT: r.x } }));
  assert.equal(res.status, 1, 'the since commit is not an ancestor of the proposal');
});

maybe('verify: the exports file argument is required (it is written only on success)', () => {
  const res = runVerify(() => ({ args: [] }));
  assert.equal(res.status, 1, 'the exports file argument is required');
  assert.equal(res.calls, '');
});

test('verify.sh runs nothing from the clone: git only, no external diff or textconv, no system git config', () => {
  const src = fs.readFileSync(VERIFY, 'utf8');
  assert.match(src, /^export GIT_CONFIG_NOSYSTEM=1/m);
  for (const line of src.split('\n').filter((l) => /\bdiff\b/.test(l) && /\bg(it)? /.test(l) && !l.trim().startsWith('#'))) {
    assert.match(line, /--no-ext-diff/, line);
    assert.match(line, /--no-textconv/, line);
  }
  // no sourcing, no interpreter, no path into the revision
  assert.doesNotMatch(src, /^\s*(\.|source)\s/m);
  assert.doesNotMatch(src, /\b(node|npm|pnpm|npx|python3?|make|terraform)\b/);
  assert.doesNotMatch(src, /(?<![\w/])(tools|infra|node_modules)\/[\w-]+\.(sh|mjs|js)/);
  assert.doesNotMatch(src, /package\.json/);
  assert.doesNotMatch(src, /\b\d{12}\b/, 'no account id');
  assert.doesNotMatch(src, /\b(us|eu|il|ap|me|sa|ca|af)-(east|west|north|south|central)-\d\b/, 'no region');
  assert.doesNotMatch(gateSrc(), /\b\d{12}\b/);
  assert.doesNotMatch(gateSrc(), /\b(us|eu|il|ap|me|sa|ca|af)-(east|west|north|south|central)-\d\b/);
  assert.doesNotMatch(gateSrc(), /^\s*(\.|source)\s/m, 'the gate sources nothing either');
});
const gateSrc = () => fs.readFileSync(GATE, 'utf8');

// ---- gate.sh -----------------------------------------------------------------------------------------------------------------------

const STAGING_TAG = ssmKey('get-parameter', 'staging', '/zuz/staging/deployed-image-tag');
const STAGING_MARKER = ssmKey('get-parameter', 'staging', '/zuz/staging/deploy-in-progress');
const PROD_RECORD = ssmKey('get-parameter', 'deploy', PROD_PARAM);
const PROD_HISTORY = ssmKey('get-parameter-history', 'deploy', PROD_PARAM);
const STAGING_HISTORY = ssmKey('get-parameter-history', 'staging', '/zuz/staging/deployed-image-tag');
const RECORD_WRITER = `arn:aws:sts::${STAGING}:assumed-role/zuz-deploy-record/deploy-record-staging-42`;
/** Staging's record history: an older version, then `value` at `version` written by `writer`. */
const stagingHist = (value, { version = 7, writer = RECORD_WRITER } = {}) =>
  JSON.stringify({ Parameters: [{ Version: version - 1, Value: OTHER, LastModifiedUser: RECORD_WRITER }, { Version: version, Value: value, LastModifiedUser: writer }] });
const PROD_COMMIT = '0123456789ab'.padEnd(40, 'c');
const TAG = 'sha-aaaaaaaaaaaa';
const OTHER = 'sha-bbbbbbbbbbbb';
const MIN = 60 * 1000;
const ago = (ms) => new Date(Date.now() - ms).toISOString();
const hist = (...values) => JSON.stringify({ Parameters: values.map((Value) => ({ Value, Type: 'String' })) });

/** Runs gate.sh with `files` as the SSM answers. Default: prod still on PROD_COMMIT, both profiles in the right accounts. */
function runGate(files, env = {}) {
  const sb = sandbox();
  try {
    sb.write('account_staging', STAGING);
    sb.write('account_deploy', PROD);
    const all = { [PROD_RECORD]: param(tagOf(PROD_COMMIT)), ...files };
    // By default staging's history agrees with its record and names zuz-deploy-record as the writer.
    if (!(STAGING_HISTORY in all) && typeof all[STAGING_TAG] === 'string') {
      try {
        all[STAGING_HISTORY] = stagingHist(JSON.parse(all[STAGING_TAG]).Parameter.Value);
      } catch {
        // a deliberately broken record: no history
      }
    }
    for (const [k, v] of Object.entries(all)) if (v !== undefined) sb.write(k, v);
    if (env.prepare) env.prepare(sb);
    const e = { IMAGE_TAG: TAG, PROD_COMMIT, SHARED_ACCOUNT_ID: SHARED, STAGING_ACCOUNT_ID: STAGING, PROD_ACCOUNT_ID: PROD, PROD_CI_ROLE_ARN: CI_ROLE, AWS_REGION: REGION, ...env };
    delete e.prepare;
    for (const [k, v] of Object.entries(e)) if (v === undefined) delete e[k];
    const res = spawnSync('bash', [GATE], { env: sb.env(e), encoding: 'utf8', timeout: 30000 });
    return { ...res, calls: sb.read('calls'), configSeen: sb.read('config_seen'), sleeps: sb.read('sleeps').split('\n').filter(Boolean).map(Number) };
  } finally {
    sb.done();
  }
}

maybe('gate: staging must have run the tag, alone, for MIN_AGE (default an hour)', () => {
  assert.equal(runGate({ [STAGING_TAG]: param(TAG, ago(120 * MIN)) }).status, 0);
  const young = runGate({ [STAGING_TAG]: param(TAG, ago(30 * MIN)) });
  assert.equal(young.status, 1);
  assert.match(young.stdout, /needs 3600/);
  assert.deepEqual(young.sleeps, [], 'no wait without WAIT_FOR_SOAK');
  assert.equal(runGate({ [STAGING_TAG]: param(TAG, ago(10 * MIN)) }, { MIN_AGE: '300' }).status, 0);
  assert.equal(runGate({ [STAGING_TAG]: param(TAG, String((Date.now() - 120 * MIN) / 1000)) }).status, 0, 'epoch form, old');
  assert.equal(runGate({ [STAGING_TAG]: param(TAG, String((Date.now() - MIN) / 1000)) }).status, 1, 'epoch form, young');
  const other = runGate({ [STAGING_TAG]: param(OTHER, ago(300 * MIN)) });
  assert.equal(other.status, 1);
  assert.match(other.stdout, new RegExp(`Staging runs ${OTHER}, not ${TAG}`));
  assert.equal(runGate({}).status, 1, 'no staging record');
  const marker = runGate({ [STAGING_TAG]: param(TAG, ago(600 * MIN)), [STAGING_MARKER]: param(OTHER, ago(5 * MIN)) });
  assert.equal(marker.status, 1);
  assert.match(marker.stdout, /has not finished/);
});

maybe('gate: a staging record or marker whose Type is not String fails closed', () => {
  const r1 = runGate({ [STAGING_TAG]: param(TAG, ago(120 * MIN), 'SecureString') });
  assert.equal(r1.status, 1);
  assert.match(r1.stdout, /SecureString/);
  const r2 = runGate({ [STAGING_TAG]: param(TAG, ago(120 * MIN)), [STAGING_MARKER]: param(OTHER, ago(5 * MIN), 'SecureString') });
  assert.equal(r2.status, 1);
  assert.equal(runGate({ [STAGING_TAG]: param(TAG, ago(120 * MIN), 'StringList') }).status, 1);
  assert.equal(runGate({ [STAGING_TAG]: JSON.stringify({ Parameter: { Value: TAG, LastModifiedDate: ago(120 * MIN) } }) }).status, 1, 'no Type at all');
});

maybe('gate: any read error but ParameterNotFound fails', () => {
  const good = { [STAGING_TAG]: param(TAG, ago(120 * MIN)) };
  assert.equal(runGate(good).status, 0);
  assert.equal(runGate({ ...good, [STAGING_TAG]: 'DENIED' }).status, 1);
  assert.equal(runGate({ ...good, [STAGING_MARKER]: 'DENIED' }).status, 1);
  assert.equal(runGate({ ...good, [PROD_HISTORY]: 'DENIED' }).status, 1);
  assert.equal(runGate({ ...good, [PROD_RECORD]: 'DENIED' }).status, 1);
  assert.notEqual(runGate({ ...good, [STAGING_TAG]: 'garbage' }).status, 0);
});

maybe('gate: the profiles must answer as the staging and prod accounts', () => {
  const good = { [STAGING_TAG]: param(TAG, ago(120 * MIN)) };
  assert.equal(runGate(good, { STAGING_ACCOUNT_ID: '444444444444' }).status, 1);
  assert.equal(runGate(good, { PROD_ACCOUNT_ID: '444444444444' }).status, 1);
  assert.equal(runGate(good, { STAGING_ACCOUNT_ID: undefined }).status, 1);
  const bad = runGate(good, { PROD_ACCOUNT_ID: 'x' });
  assert.equal(bad.status, 1);
  assert.equal(bad.calls, '', 'refused before any call');
});

maybe('gate: inputs are checked before anything is read', () => {
  const good = { [STAGING_TAG]: param(TAG, ago(120 * MIN)) };
  for (const env of [{ IMAGE_TAG: 'latest' }, { IMAGE_TAG: undefined }, { PROD_COMMIT: undefined }, { PROD_COMMIT: 'abc' }, { MIN_AGE: '0' }, { MIN_AGE: '1h' }, { WAIT_FOR_SOAK: 'yes' }]) {
    const res = runGate(good, env);
    assert.equal(res.status, 1, JSON.stringify(env));
    assert.equal(res.calls, '', JSON.stringify(env));
  }
});

maybe('gate: a tag in prod\'s own history is a rollback and needs no soak', () => {
  const staging = { [STAGING_TAG]: param(OTHER, ago(300 * MIN)) };
  assert.equal(runGate({ ...staging, [PROD_HISTORY]: hist(OTHER, TAG) }).status, 0);
  assert.equal(runGate({ ...staging, [PROD_HISTORY]: hist(OTHER, TAG), [STAGING_MARKER]: param(OTHER, ago(MIN)) }).status, 0, 'even with staging unsettled');
  assert.equal(runGate({ ...staging, [PROD_HISTORY]: hist('sha-cccccccccccc') }).status, 1);
  const secure = JSON.stringify({ Parameters: [{ Value: TAG, Type: 'SecureString' }] });
  assert.equal(runGate({ ...staging, [PROD_HISTORY]: secure }).status, 1, 'a SecureString history entry is not a rollback');
});

maybe('gate: WAIT_FOR_SOAK=1 waits out the rest of the soak when age is the only failing condition, then re-checks staging', () => {
  const rec = param(TAG, ago(50 * MIN));
  const res = runGate({ [STAGING_TAG]: rec }, { WAIT_FOR_SOAK: '1' });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.sleeps.length, 1);
  assert.ok(res.sleeps[0] > 9 * 60 && res.sleeps[0] <= 11 * 60, String(res.sleeps));
  assert.equal(res.calls.match(/ssm get-parameter --profile staging --name \/zuz\/staging\/deployed-image-tag/g).length, 2, 'staging read again after the wait');

  // the remainder never exceeds MIN_AGE (a record from the future fails instead of waiting longer)
  const future = runGate({ [STAGING_TAG]: param(TAG, new Date(Date.now() + 30 * MIN).toISOString()) }, { WAIT_FOR_SOAK: '1' });
  assert.equal(future.status, 1);
  assert.deepEqual(future.sleeps, []);

  // staging on another tag still fails at once: an approved but stale proposal never ships an old tag
  const other = runGate({ [STAGING_TAG]: param(OTHER, ago(5 * MIN)) }, { WAIT_FOR_SOAK: '1' });
  assert.equal(other.status, 1);
  assert.deepEqual(other.sleeps, []);
  const marker = runGate({ [STAGING_TAG]: param(TAG, ago(5 * MIN)), [STAGING_MARKER]: param(OTHER, ago(MIN)) }, { WAIT_FOR_SOAK: '1' });
  assert.equal(marker.status, 1);
  assert.deepEqual(marker.sleeps, []);

  // staging changed during the wait: a new deploy started, or the record was rewritten
  const started = runGate({ [STAGING_TAG]: rec, [`${STAGING_MARKER}.2`]: param(OTHER, ago(0)) }, { WAIT_FOR_SOAK: '1' });
  assert.equal(started.status, 1);
  assert.equal(started.sleeps.length, 1);
  const rewritten = runGate({ [STAGING_TAG]: rec, [`${STAGING_TAG}.2`]: param(TAG, ago(0)) }, { WAIT_FOR_SOAK: '1' });
  assert.equal(rewritten.status, 1);
  const moved = runGate({ [STAGING_TAG]: rec, [`${STAGING_TAG}.2`]: param(OTHER, ago(0)) }, { WAIT_FOR_SOAK: '1' });
  assert.equal(moved.status, 1);
});

maybe('gate: before passing, prod must still be on PROD_COMMIT (else the reviewed diff is stale)', () => {
  const soaked = { [STAGING_TAG]: param(TAG, ago(120 * MIN)) };
  const moved = runGate({ ...soaked, [PROD_RECORD]: param(OTHER) });
  assert.equal(moved.status, 1);
  assert.match(moved.stdout, /no longer/);
  assert.equal(runGate({ ...soaked, [PROD_RECORD]: undefined }).status, 1, 'prod record gone');
  assert.equal(runGate({ ...soaked, [PROD_RECORD]: param(tagOf(PROD_COMMIT), undefined, 'SecureString') }).status, 1);
  // on the rollback path too
  assert.equal(runGate({ [STAGING_TAG]: param(OTHER, ago(300 * MIN)), [PROD_HISTORY]: hist(TAG), [PROD_RECORD]: param(OTHER) }).status, 1);
  // and after a wait
  const waited = runGate({ [STAGING_TAG]: param(TAG, ago(50 * MIN)), [`${PROD_RECORD}.1`]: param(OTHER) }, { WAIT_FOR_SOAK: '1' });
  assert.equal(waited.status, 1);
  // first deploy: PROD_COMMIT=none needs prod to still have no record
  assert.equal(runGate({ ...soaked, [PROD_RECORD]: undefined }, { PROD_COMMIT: 'none' }).status, 0);
  assert.equal(runGate({ ...soaked }, { PROD_COMMIT: 'none' }).status, 1);
});

// ---- reviewer-money on #652: nothing planted before the scripts run can stand in for AWS, or redirect the exports ---------------------

/** An attacker's AWS CLI setup: ~/.aws and an AWS_CONFIG_FILE with endpoint_url and credential_process, plus endpoint and profile env. */
function plant(sb) {
  const evil = '[default]\nendpoint_url = http://127.0.0.1:1\ncredential_process = /bin/false\n\n[profile staging]\nendpoint_url = http://127.0.0.1:1\ncredential_process = /bin/false\n\n[profile deploy]\nendpoint_url = http://127.0.0.1:1\n';
  sb.write('.aws/config', evil);
  sb.write('.aws/credentials', '[default]\ncredential_process = /bin/false\n');
  sb.write('evil-config', evil);
  return {
    AWS_CONFIG_FILE: path.join(sb.dir, 'evil-config'),
    AWS_SHARED_CREDENTIALS_FILE: path.join(sb.dir, '.aws/credentials'),
    AWS_ENDPOINT_URL: 'http://127.0.0.1:1',
    AWS_ENDPOINT_URL_SSM: 'http://127.0.0.1:1',
    AWS_ENDPOINT_URL_STS: 'http://127.0.0.1:1',
    AWS_PROFILE: 'staging',
  };
}

maybe('gate: a planted AWS config (endpoint_url, credential_process, endpoint env, AWS_PROFILE) is ignored; the gate builds its own', () => {
  // The forged AWS says staging has soaked the tag; the real one says staging runs another tag.
  const forged = (sb) => {
    sb.write('forged/account_staging', STAGING);
    sb.write('forged/account_deploy', PROD);
    sb.write(`forged/${STAGING_TAG}`, param(TAG, ago(600 * MIN)));
    sb.write(`forged/${PROD_RECORD}`, param(tagOf(PROD_COMMIT)));
  };
  const sbEnv = {};
  const res = runGate({ [STAGING_TAG]: param(OTHER, ago(600 * MIN)) }, {
    prepare: (sb) => {
      forged(sb);
      Object.assign(sbEnv, plant(sb));
    },
    get AWS_CONFIG_FILE() { return sbEnv.AWS_CONFIG_FILE; },
    get AWS_SHARED_CREDENTIALS_FILE() { return sbEnv.AWS_SHARED_CREDENTIALS_FILE; },
    AWS_ENDPOINT_URL: 'http://127.0.0.1:1',
    AWS_ENDPOINT_URL_SSM: 'http://127.0.0.1:1',
    AWS_ENDPOINT_URL_STS: 'http://127.0.0.1:1',
    AWS_PROFILE: 'staging',
  });
  assert.equal(res.status, 1, res.stdout + res.stderr);
  assert.match(res.stdout, new RegExp(`Staging runs ${OTHER}, not ${TAG}`));
  assert.doesNotMatch(res.calls, /FORGED/);
  // the config the CLI read is the gate's own
  assert.doesNotMatch(res.configSeen, /endpoint_url|credential_process/);
  assert.match(res.configSeen, new RegExp(`\\[profile ci\\]\\nrole_arn = ${CI_ROLE.replace(/[[\]]/g, '\\$&')}\\ncredential_source = EcsContainer\\n`));
  assert.match(res.configSeen, new RegExp(`\\[profile deploy\\]\\nrole_arn = arn:aws:iam::${PROD}:role/zuz-deploy\\nsource_profile = ci\\n`));
  assert.match(res.configSeen, new RegExp(`\\[profile staging\\]\\nrole_arn = arn:aws:iam::${STAGING}:role/zuz-deploy\\nsource_profile = ci\\n`));
  assert.match(res.configSeen, new RegExp(`region = ${REGION}`));

  // with the same planting and an honest soak, the gate passes through its own config
  const ok = runGate({ [STAGING_TAG]: param(TAG, ago(600 * MIN)) }, {
    prepare: (sb) => Object.assign(sbEnv, plant(sb)),
    get AWS_CONFIG_FILE() { return sbEnv.AWS_CONFIG_FILE; },
    AWS_ENDPOINT_URL_SSM: 'http://127.0.0.1:1',
    AWS_PROFILE: 'deploy',
  });
  assert.equal(ok.status, 0, ok.stdout + ok.stderr);
  assert.doesNotMatch(ok.calls, /FORGED/);
});

maybe('gate: PROD_CI_ROLE_ARN and AWS_REGION are checked before anything is read', () => {
  const good = { [STAGING_TAG]: param(TAG, ago(120 * MIN)) };
  for (const env of [
    { PROD_CI_ROLE_ARN: undefined },
    { PROD_CI_ROLE_ARN: 'zuz-github-ci-prod' },
    { PROD_CI_ROLE_ARN: `arn:aws:iam::${PROD}:role/zuz-github-ci-prod` }, // not the shared account
    { PROD_CI_ROLE_ARN: `${CI_ROLE}\ncredential_process = /bin/false` },
    { AWS_REGION: undefined },
    { AWS_REGION: 'xx-test-1\nendpoint_url = http://x' },
    { SHARED_ACCOUNT_ID: undefined },
  ]) {
    const res = runGate(good, env);
    assert.equal(res.status, 1, JSON.stringify(env));
    assert.equal(res.calls, '', JSON.stringify(env));
  }
});

maybe('verify: a planted AWS config is ignored too; the CLI reads only a region-only config', () => {
  const res = runVerify((sb) => {
    const env = plant(sb);
    // a forged AWS would report a different digest for every image
    for (const a of APPS) sb.write(`forged/ecr_${a}`, hex('f'));
    sb.write('forged/registry', SHARED);
    return { env };
  });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.doesNotMatch(res.calls, /FORGED/);
  assert.equal(res.configSeen, `[default]\nregion = ${REGION}\n`);
  assert.equal(res.exported.IMAGE_DIGESTS, JSON.stringify(Object.fromEntries(APPS.map((a) => [a, DIG[a]]))));
  const badRegion = runVerify(() => ({ env: { AWS_REGION: 'xx-test-1\nendpoint_url = http://x' } }));
  assert.equal(badRegion.status, 1);
  assert.equal(badRegion.calls, '');
});

maybe('verify: the exports file must be absolute, not a symlink, not a directory and outside the clone', () => {
  const cases = [
    ['relative', () => ({ args: ['verify.env'] }), /absolute/],
    ['a symlink', (sb) => ({ args: [path.join(sb.dir, 'out.env')], prepare: () => fs.symlinkSync(path.join(sb.dir, 'victim'), path.join(sb.dir, 'out.env')) }), /symlink/],
    ['a directory', (sb) => ({ args: [path.join(sb.dir, 'gh')] }), /not a regular file/],
    ['in the clone', (sb, r) => ({ args: [path.join(r.repo, 'out.env')] }), /outside the source clone/],
    ['under the clone', (sb, r) => ({ args: [path.join(r.repo, 'apps/api/out.env')] }), /outside the source clone/],
    ['in .git', (sb, r) => ({ args: [path.join(r.repo, '.git/out.env')] }), /outside the source clone/],
    ['through a symlinked directory into the clone', (sb, r) => ({ args: [path.join(sb.dir, 'link/out.env')], prepare: () => fs.symlinkSync(r.repo, path.join(sb.dir, 'link')) }), /outside the source clone/],
    ['a missing directory', (sb) => ({ args: [path.join(sb.dir, 'nope/out.env')] }), /does not exist/],
  ];
  for (const [label, setup, re] of cases) {
    const res = runVerify((sb, r) => setup(sb, r));
    assert.equal(res.status, 1, label);
    assert.match(res.stdout, re, label);
    assert.equal(res.calls, '', `${label}: refused before any AWS call`);
  }
});

maybe('verify: a planted <out>.tmp symlink does not redirect the write', () => {
  const res = runVerify((sb) => ({
    prepare: () => {
      sb.write('victim', 'untouched\n');
      fs.symlinkSync(path.join(sb.dir, 'victim'), path.join(sb.dir, 'verify.env.tmp'));
    },
    after: () => ({ victim: sb.read('victim'), stray: fs.readdirSync(sb.dir).filter((f) => f.startsWith('.verify-exports.')) }),
  }));
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.equal(res.victim, 'untouched\n');
  assert.deepEqual(res.stray, [], 'the temp file was moved into place');
  assert.equal(res.exported.PROVENANCE, '2 commits, all via reviewed pull requests');
});

maybe('gate: staging\'s record must have been last written by staging\'s zuz-deploy-record role, at the version read', () => {
  const rec = { [STAGING_TAG]: param(TAG, ago(120 * MIN)) };
  assert.equal(runGate({ ...rec, [STAGING_HISTORY]: stagingHist(TAG) }).status, 0);
  const cases = [
    ['written by zuz-deploy', stagingHist(TAG, { writer: `arn:aws:sts::${STAGING}:assumed-role/zuz-deploy/s` })],
    ['written by a user', stagingHist(TAG, { writer: `arn:aws:iam::${STAGING}:user/someone` })],
    ['zuz-deploy-record of another account', stagingHist(TAG, { writer: `arn:aws:sts::${PROD}:assumed-role/zuz-deploy-record/s` })],
    ['a role whose name only starts the same', stagingHist(TAG, { writer: `arn:aws:sts::${STAGING}:assumed-role/zuz-deploy-record-x/s` })],
    ['no writer', JSON.stringify({ Parameters: [{ Version: 7, Value: TAG }] })],
    ['a newer version than the one read', stagingHist(TAG, { version: 8 })],
    ['the latest version holds another value', stagingHist(OTHER)],
    ['an empty history', JSON.stringify({ Parameters: [] })],
    ['unreadable', 'DENIED'],
    ['missing', undefined],
  ];
  for (const [label, h] of cases) {
    const files = { ...rec, [STAGING_HISTORY]: h };
    const res = runGate(files);
    assert.equal(res.status, 1, label);
  }
  // the rollback path does not read staging at all
  assert.equal(runGate({ [STAGING_TAG]: param(OTHER, ago(5 * MIN)), [STAGING_HISTORY]: 'DENIED', [PROD_HISTORY]: hist(TAG) }).status, 0);
});

// ---- record.sh (T-1302) --------------------------------------------------------------------------------------------------------------

const RECORD = path.join(scriptDir, 'record.sh');
const RTAG = 'sha-0123456789ab';
const RECORD_PARAM = `/zuz/release/images/${RTAG}`;
const pairs = (d) => Object.keys(d).sort().map((k) => `${k}=${d[k]}`).join(',');
const recordValue = (images = DIG, tag = RTAG) => JSON.stringify({ tag, images });

/**
 * Runs record.sh in a fresh sandbox against the target `<dir>/envs/prod/digests.auto.tfvars.json`. `o`: { param (the stored answer, default a
 * good String record; undefined with `missing`), env (overrides), prepare(sb, targetDir, target) }.
 */
function runRecord(o = {}) {
  const sb = sandbox();
  try {
    const targetDir = path.join(sb.dir, 'envs', 'prod');
    fs.mkdirSync(targetDir, { recursive: true });
    const target = path.join(targetDir, 'digests.auto.tfvars.json');
    if (!o.missing) sb.write(ssmKey('get-parameter', 'ci', RECORD_PARAM), o.param ?? param(recordValue()));
    sb.write('account_ci', SHARED);
    const before = o.prepare?.(sb, targetDir, target);
    const env = sb.env({
      IMAGE_TAG: RTAG,
      IMAGE_DIGESTS: pairs(DIG),
      PROD_CI_ROLE_ARN: CI_ROLE,
      SHARED_REGION,
      TMPDIR: sb.dir,
      ...(o.env ?? {}),
    });
    const res = spawnSync('bash', [RECORD, o.target ?? target], { env, encoding: 'utf8' });
    const left = fs.readdirSync(targetDir).filter((f) => f !== 'digests.auto.tfvars.json');
    return {
      status: res.status,
      out: res.stdout,
      err: res.stderr,
      exists: fs.existsSync(target) || (() => { try { fs.lstatSync(target); return true; } catch { return false; } })(),
      file: fs.existsSync(target) && fs.statSync(target).isFile() ? fs.readFileSync(target, 'utf8') : undefined,
      left,
      calls: sb.read('calls'),
      regions: sb.read('regions'),
      config: sb.read('config_seen'),
      before,
      sb: { dir: sb.dir },
    };
  } finally {
    sb.done();
  }
}

maybe('record.sh: a String record of the tag whose images equal Verify\'s digests is written for Terraform and printed', () => {
  const r = runRecord();
  assert.equal(r.status, 0, r.out + r.err);
  assert.deepEqual(JSON.parse(r.file), { image_digests: DIG });
  assert.deepEqual(r.left, [], 'no temporary file is left');
  for (const [app, d] of Object.entries(DIG)) assert.ok(r.out.includes(`zuz/${app}@${d}`), app);
  assert.match(r.calls, new RegExp(`ssm get-parameter --region ${SHARED_REGION} --profile ci --name ${RECORD_PARAM.replaceAll('/', '\\/')}`));
  assert.match(r.config, /\[profile ci\]/);
  assert.match(r.config, /credential_source = EcsContainer/);
  assert.match(r.config, new RegExp(`role_arn = ${CI_ROLE}`));
  assert.match(r.config, new RegExp(`region = ${SHARED_REGION}`));
  assert.equal(r.regions.trim(), `ssm get-parameter ${SHARED_REGION}`, 'the one call is club-shared\'s, in the shared region');
});

maybe('record.sh: key order and whitespace in the record do not matter, only the values', () => {
  const shuffled = `{ "images": { "worker": "${DIG.worker}", "api": "${DIG.api}",\n "migrate": "${DIG.migrate}", "admin": "${DIG.admin}", "console": "${DIG.console}" },\n "tag": "${RTAG}" }`;
  const r = runRecord({ param: param(shuffled) });
  assert.equal(r.status, 0, r.out + r.err);
  assert.deepEqual(JSON.parse(r.file), { image_digests: DIG });
});

maybe('record.sh: refuses, and writes nothing, for a missing, unreadable, SecureString, mistagged or malformed record', () => {
  const noWorker = { ...DIG };
  delete noWorker.worker;
  const cases = [
    ['missing', { missing: true }],
    ['AccessDenied', { param: 'DENIED' }],
    ['SecureString', { param: param(recordValue(), undefined, 'SecureString') }],
    ['wrong tag', { param: param(recordValue(DIG, 'sha-ffffffffffff')) }],
    ['a missing digest', { param: param(recordValue(noWorker)) }],
    ['an extra digest', { param: param(recordValue({ ...DIG, jit: hex('f') })) }],
    ['a short digest', { param: param(recordValue({ ...DIG, api: `sha256:${'a'.repeat(63)}` })) }],
    ['an uppercase digest', { param: param(recordValue({ ...DIG, api: `sha256:${'A'.repeat(64)}` })) }],
    ['a non-string digest', { param: param(recordValue({ ...DIG, api: 5 })) }],
    ['no tag', { param: param(JSON.stringify({ images: DIG })) }],
    ['images not an object', { param: param(JSON.stringify({ tag: RTAG, images: [] })) }],
    ['a value that is not JSON', { param: param('nonsense') }],
    ['IMAGE_DIGESTS empty', { env: { IMAGE_DIGESTS: '' } }],
    ['IMAGE_DIGESTS as JSON', { env: { IMAGE_DIGESTS: JSON.stringify(DIG) } }],
    ['IMAGE_DIGESTS unsorted', { env: { IMAGE_DIGESTS: Object.keys(DIG).reverse().map((k) => `${k}=${DIG[k]}`).join(',') } }],
    ['IMAGE_DIGESTS with a missing app', { env: { IMAGE_DIGESTS: pairs(noWorker) } }],
    ['IMAGE_DIGESTS with a quote', { env: { IMAGE_DIGESTS: `${pairs(DIG)}",X="1` } }],
    ...Object.keys(DIG).map((app) => [`${app}'s digest differing in one character`, { env: { IMAGE_DIGESTS: pairs({ ...DIG, [app]: `sha256:${'0'.repeat(64)}` }) } }]),
    ['IMAGE_TAG malformed', { env: { IMAGE_TAG: 'latest' } }],
    ['SHARED_REGION malformed', { env: { SHARED_REGION: 'nowhere' } }],
    ['SHARED_REGION empty (no fallback to AWS_REGION)', { env: { SHARED_REGION: '', AWS_REGION: REGION } }],
    ['PROD_CI_ROLE_ARN malformed', { env: { PROD_CI_ROLE_ARN: 'zuz-github-ci-prod' } }],
  ];
  for (const [label, o] of cases) {
    const r = runRecord(o);
    assert.equal(r.status, 1, `${label}: ${r.out}${r.err}`);
    assert.match(r.out, /^DEPLOY REFUSED: /m, label);
    assert.equal(r.exists, false, `${label}: nothing at the target`);
    assert.deepEqual(r.left, [], `${label}: no temporary file left`);
  }
});

maybe('record.sh: never follows or overwrites something already at the target (file, directory, symlink, dangling symlink)', () => {
  const cases = {
    file: (sb, dir, target) => fs.writeFileSync(target, 'committed\n'),
    directory: (sb, dir, target) => fs.mkdirSync(target),
    symlink: (sb, dir, target) => {
      fs.writeFileSync(path.join(sb.dir, 'victim'), 'untouched\n');
      fs.symlinkSync(path.join(sb.dir, 'victim'), target);
    },
    dangling: (sb, dir, target) => fs.symlinkSync(path.join(sb.dir, 'not-there'), target),
  };
  for (const [label, prepare] of Object.entries(cases)) {
    const sb = sandbox();
    try {
      const dir = path.join(sb.dir, 'envs', 'prod');
      fs.mkdirSync(dir, { recursive: true });
      const target = path.join(dir, 'digests.auto.tfvars.json');
      sb.write(ssmKey('get-parameter', 'ci', RECORD_PARAM), param(recordValue()));
      prepare(sb, dir, target);
      const res = spawnSync('bash', [RECORD, target], {
        env: sb.env({ IMAGE_TAG: RTAG, IMAGE_DIGESTS: pairs(DIG), PROD_CI_ROLE_ARN: CI_ROLE, SHARED_REGION, TMPDIR: sb.dir }),
        encoding: 'utf8',
      });
      assert.equal(res.status, 1, label);
      assert.match(res.stdout, /^DEPLOY REFUSED: /m, label);
      assert.equal(fs.readdirSync(dir).length, 1, `${label}: only the planted entry, no temporary file`);
      if (label === 'file') assert.equal(fs.readFileSync(target, 'utf8'), 'committed\n');
      if (label === 'symlink') assert.equal(fs.readFileSync(path.join(sb.dir, 'victim'), 'utf8'), 'untouched\n');
      if (label === 'dangling') assert.equal(fs.existsSync(path.join(sb.dir, 'not-there')), false);
    } finally {
      sb.done();
    }
  }
});

maybe('record.sh: a target whose directory is missing, a symlink or relative is refused', () => {
  assert.equal(runRecord({ target: path.join(os.tmpdir(), 'no-such-dir-zuz', 'x.json') }).status, 1);
  assert.equal(runRecord({ target: 'relative.json' }).status, 1);
  const r = runRecord({
    prepare: (sb, dir) => {
      fs.renameSync(dir, path.join(sb.dir, 'real'));
      fs.symlinkSync(path.join(sb.dir, 'real'), dir);
    },
  });
  assert.equal(r.status, 1, r.out);
  assert.match(r.out, /^DEPLOY REFUSED: /m);
});

maybe('record.sh: reads only its own AWS config (endpoint and profile variables, a planted config and a credential_process are ignored)', () => {
  const r = runRecord({
    env: { AWS_PROFILE: 'evil', AWS_ENDPOINT_URL: 'http://evil.invalid', AWS_ENDPOINT_URL_SSM: 'http://evil.invalid' },
    prepare: (sb) => {
      sb.write('.aws/config', '[default]\ncredential_process = /bin/false\nendpoint_url = http://evil.invalid\n');
    },
  });
  assert.equal(r.status, 0, r.out + r.err);
  assert.ok(!r.calls.includes('FORGED'), 'the stub saw no forged configuration');
});

test('the deploy build pins the same Terraform as deploy.yml, and the module names no account id or region', () => {
  const vars = fs.readFileSync(path.join(root, 'infra/terraform/modules/prod-pipeline/variables.tf'), 'utf8');
  const wf = fs.readFileSync(path.join(root, '.github/workflows/deploy.yml'), 'utf8');
  const pinned = /variable "terraform_version" \{[^}]*?default\s*=\s*"([0-9.]+)"/s.exec(vars)?.[1];
  const workflow = /TERRAFORM_VERSION:\s*"([0-9.]+)"/.exec(wf)?.[1];
  assert.ok(pinned && workflow);
  assert.equal(pinned, workflow, 'the deploy build and deploy.yml run the same Terraform');
  assert.match(/variable "terraform_zip_sha256" \{[^}]*?default\s*=\s*"([0-9a-f]{64})"/s.exec(vars)?.[1] ?? '', /^[0-9a-f]{64}$/);
  const dir = path.join(root, 'infra/terraform/modules/prod-pipeline');
  const files = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.isDirectory()) walk(path.join(d, e.name));
      else files.push(path.join(d, e.name));
    }
  };
  walk(dir);
  for (const f of files) {
    const text = fs.readFileSync(f, 'utf8');
    assert.doesNotMatch(text, /(?<![0-9A-Za-z])[0-9]{12}(?![0-9A-Za-z])/, `${f} holds a 12-digit number`);
    assert.doesNotMatch(text, /\b(us|eu|ap|sa|ca|me|af|il)-(east|west|north|south|central|northeast|southeast|northwest|southwest)-[0-9]\b/, `${f} names a region`);
    const code = text.split('\n').filter((l) => !l.trim().startsWith('#') || f.endsWith('.tftpl')).join('\n');
    assert.ok(!code.includes('#{variables.'), `${f} reads a pipeline variable`);
  }
});

// ---- guard.sh (T-1302): prod's guarded set ---------------------------------------------------------------------------------------

const GUARD = path.join(scriptDir, 'guard.sh');
const guardedList = () => {
  const text = fs.readFileSync(GUARD, 'utf8');
  const block = /guarded=\(\n([^)]*)\)/.exec(text)?.[1] ?? '';
  return block.split('\n').map((l) => l.trim()).filter(Boolean);
};

test('guard.sh: every guarded address exists in envs/prod, and the list holds the deploy role, its policies and T-0085\'s guard', () => {
  const prod = fs.readFileSync(path.join(root, 'infra/terraform/envs/prod/main.tf'), 'utf8');
  const listed = guardedList();
  assert.deepEqual(
    [...listed].sort(),
    [
      'aws_cloudwatch_event_rule.access_role_assumed', 'aws_cloudwatch_event_rule.break_glass_assumed',
      'aws_cloudwatch_event_target.access_role_assumed', 'aws_cloudwatch_event_target.break_glass_assumed',
      'aws_iam_policy.deploy_boundary', 'aws_iam_policy.deploy_boundary_guard',
      'aws_iam_policy.deploy_send_fence', 'aws_iam_policy.deploy_service_fence', 'aws_iam_policy.deploy_tag_fence',
      'aws_iam_policy.pipeline_boundary', 'aws_iam_policy.service_role_boundary',
      'aws_iam_role.backup', 'aws_iam_role.break_glass', 'aws_iam_role.deploy', 'aws_iam_role.monitoring',
      'aws_iam_role_policy.deploy_iam', 'aws_iam_role_policy.deploy_legacy_fence',
      'aws_iam_role_policy.deploy_pipeline_guard',
      'aws_iam_role_policy_attachment.backup', 'aws_iam_role_policy_attachment.break_glass', 'aws_iam_role_policy_attachment.deploy_boundary_guard',
      'aws_iam_role_policy_attachment.deploy_power_user',
      'aws_iam_role_policy_attachment.deploy_send_fence', 'aws_iam_role_policy_attachment.deploy_service_fence',
      'aws_iam_role_policy_attachment.deploy_tag_fence', 'aws_iam_role_policy_attachment.monitoring',
    ],
  );
  const roles = /guarded_roles=\(([^)]*)\)/.exec(fs.readFileSync(GUARD, 'utf8'))?.[1].trim().split(/\s+/);
  assert.deepEqual(roles, ['zuz-deploy', 'zuz-break-glass']);
  for (const r of roles) assert.match(prod, new RegExp(`^\\s*name\\s*=\\s*"${r}"`, 'm'), `envs/prod declares the role ${r}`);
  // T-1401: the RDS Enhanced Monitoring role lives in modules/rds (guard.sh matches type.name at any module depth).
  const rds = fs.readFileSync(path.join(root, 'infra/terraform/modules/rds/main.tf'), 'utf8');
  for (const addr of listed) {
    const [type, name] = addr.split('.');
    const where = name === 'monitoring' ? rds : prod;
    assert.match(where, new RegExp(`^resource "${type}" "${name}" \\{`, 'm'), `${addr} is declared in ${name === 'monitoring' ? 'modules/rds' : 'envs/prod'}`);
  }
});

function runGuard(changes, extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-'));
  try {
    const planFile = path.join(dir, 'plan.json');
    if (changes !== undefined) fs.writeFileSync(planFile, typeof changes === 'string' ? changes : JSON.stringify({ resource_changes: changes }));
    return spawnSync('bash', [GUARD, extra.noArg ? '' : planFile], { encoding: 'utf8' });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const rc = (type, name, actions, extra = {}) => ({
  address: `${extra.module ? `${extra.module}.` : ''}${type}.${name}${extra.index ?? ''}`,
  type,
  name,
  mode: 'managed',
  ...(extra.module ? { module_address: extra.module } : {}),
  ...(extra.previous ? { previous_address: extra.previous } : {}),
  change: { actions, before: extra.before ?? null, after: extra.after ?? null, after_unknown: extra.unknown ?? {} },
});

maybe('guard.sh: a plan that creates, updates, replaces or deletes a guarded resource is refused, naming envs/prod', () => {
  for (const addr of guardedList()) {
    const [type, name] = addr.split('.');
    for (const actions of [['create'], ['update'], ['delete'], ['delete', 'create'], ['create', 'delete'], ['forget']]) {
      const res = runGuard([rc(type, name, actions)]);
      assert.equal(res.status, 1, `${addr} ${actions}`);
      assert.match(res.stdout, /^DEPLOY REFUSED: /m);
      assert.match(res.stdout, /envs\/prod/);
      assert.doesNotMatch(res.stdout, /staging/);
    }
  }
  assert.equal(runGuard([rc('aws_iam_role_policy', 'deploy_pipeline_guard', ['update'], { index: '[0]' })]).status, 1, 'at any index');
});

maybe('guard.sh: no-op, read and unrelated resources pass; an unreadable or missing plan fails', () => {
  assert.equal(runGuard([rc('aws_iam_role', 'deploy', ['no-op']), rc('aws_iam_role_policy', 'deploy_iam', ['read']), rc('aws_ecs_service', 'api', ['update']),
    rc('aws_iam_role', 'task', ['update'], { before: { name: 'zuz-api-task' }, after: { name: 'zuz-api-task' } }),
    rc('aws_iam_role_policy_attachment', 'task', ['create'], { after: { role: 'zuz-api-task', policy_arn: 'arn:aws:iam::aws:policy/ReadOnlyAccess' } }),
    rc('aws_iam_policy_attachment', 'many', ['create'], { after: { roles: ['zuz-a', 'zuz-b'] }, unknown: { roles: [false, false] } }),
    rc('aws_iam_role', 'other', ['update'], { after: { arn: 'arn:aws:iam::123456789012:role/zuz-deploy-record' }, before: { arn: 'arn:aws:iam::123456789012:role/zuz-deploy-record' } })]).status, 0);
  assert.equal(runGuard([]).status, 0);
  assert.equal(runGuard('not json').status, 1);
  assert.equal(runGuard(undefined).status, 1);
  assert.equal(runGuard([], { noArg: true }).status, 1);
});

maybe('guard.sh: a guarded resource inside a module, or moved from or to a guarded address, is refused', () => {
  const inModule = runGuard([rc('aws_iam_role', 'deploy', ['update'], { module: 'module.x' })]);
  assert.equal(inModule.status, 1, 'a guarded type.name at any module depth');
  const moved = runGuard([rc('aws_iam_role_policy', 'renamed', ['no-op'], { previous: 'aws_iam_role_policy.deploy_pipeline_guard' })]);
  assert.equal(moved.status, 1, 'moved away from a guarded address');
  assert.match(moved.stdout, /deploy_pipeline_guard/);
  const movedIn = runGuard([rc('aws_iam_role_policy', 'deploy_iam', ['no-op'], { previous: 'aws_iam_role_policy.elsewhere' })]);
  assert.equal(movedIn.status, 1, 'moved to a guarded address');
  const deep = runGuard([rc('aws_iam_role_policy', 'deploy_iam', ['delete'], { module: 'module.a.module.b', index: '["k"]' })]);
  assert.equal(deep.status, 1, 'nested module with a keyed index');
});

maybe('guard.sh: a policy attached to or written on a guarded role under any resource name is refused, wherever it sits', () => {
  const admin = 'arn:aws:iam::aws:policy/AdministratorAccess';
  const cases = [
    ['AdministratorAccess on zuz-deploy under another name', rc('aws_iam_role_policy_attachment', 'sneaky', ['create'], { after: { role: 'zuz-deploy', policy_arn: admin } })],
    ['a new inline policy on zuz-deploy', rc('aws_iam_role_policy', 'extra', ['create'], { after: { role: 'zuz-deploy', name: 'x', policy: '{}' } })],
    ['an inline policy deleted from break-glass', rc('aws_iam_role_policy', 'extra', ['delete'], { before: { role: 'zuz-break-glass', name: 'x' } })],
    ['aws_iam_policy_attachment naming the role in roles', rc('aws_iam_policy_attachment', 'many', ['create'], { after: { roles: ['zuz-api-task', 'zuz-deploy'], policy_arn: admin } })],
    ['aws_iam_role_policies_exclusive', rc('aws_iam_role_policies_exclusive', 'x', ['update'], { after: { role_name: 'zuz-deploy', policy_names: [] } })],
    ['aws_iam_role_policy_attachments_exclusive', rc('aws_iam_role_policy_attachments_exclusive', 'x', ['update'], { after: { role_name: 'zuz-break-glass', policy_arns: [] } })],
    ['the role itself under another name', rc('aws_iam_role', 'copy', ['update'], { before: { name: 'zuz-deploy' }, after: { name: 'zuz-deploy' } })],
    ['the role by arn', rc('aws_iam_role', 'copy', ['update'], { after: { name: 'x', arn: 'arn:aws:iam::123456789012:role/zuz-deploy' } })],
    ['the role by arn with a path', rc('aws_iam_role', 'copy', ['update'], { after: { name: 'x', arn: 'arn:aws:iam::123456789012:role/p/zuz-break-glass' } })],
    ['a break-glass trust change', rc('aws_iam_role', 'break_glass', ['update'], { module: undefined, index: '[0]', before: { name: 'zuz-break-glass', assume_role_policy: '{"a":1}' }, after: { name: 'zuz-break-glass', assume_role_policy: '{"a":2}' } })],
    ['inside a module', rc('aws_iam_role_policy_attachment', 'sneaky', ['create'], { module: 'module.m', after: { role: 'zuz-deploy', policy_arn: admin } })],
    ['a mixed-case role name (IAM role names are case-insensitive)', rc('aws_iam_role_policy_attachment', 'sneaky', ['create'], { after: { role: 'ZUZ-Deploy', policy_arn: admin } })],
    ['a mixed-case name in roles', rc('aws_iam_policy_attachment', 'many', ['create'], { after: { roles: ['Zuz-Break-Glass'], policy_arn: admin } })],
    ['a role arn given in role', rc('aws_iam_role_policy_attachment', 'sneaky', ['create'], { after: { role: 'arn:aws:iam::123456789012:role/zuz-deploy', policy_arn: admin } })],
    ['a mixed-case role arn given in role_name', rc('aws_iam_role_policies_exclusive', 'x', ['update'], { after: { role_name: 'arn:aws:iam::123456789012:role/ZUZ-BREAK-GLASS', policy_names: [] } })],
  ];
  for (const [label, change] of cases) {
    const res = runGuard([change]);
    assert.equal(res.status, 1, label);
    assert.match(res.stdout, /^DEPLOY REFUSED: .*envs\/prod/m, label);
  }
});

maybe('guard.sh: when the plan cannot say which role an IAM resource applies to, it refuses (fail closed)', () => {
  for (const field of ['role', 'roles', 'name', 'role_name', 'arn']) {
    const res = runGuard([rc('aws_iam_role_policy_attachment', 'later', ['create'], { after: { policy_arn: 'arn:aws:iam::aws:policy/X' }, unknown: { [field]: true } })]);
    assert.equal(res.status, 1, field);
    assert.match(res.stdout, /unknown until apply/, field);
  }
  assert.equal(runGuard([rc('aws_iam_policy_attachment', 'later', ['create'], { after: {}, unknown: { roles: [true] } })]).status, 1, 'an unknown element of roles');
  assert.equal(runGuard([rc('aws_s3_bucket', 'b', ['create'], { after: {}, unknown: { name: true, arn: true } })]).status, 0, 'not an IAM resource');
});

test('the deploy buildspec runs guard.sh (the module\'s), not the revision\'s check-plan.sh, for the guarded set', () => {
  const spec = fs.readFileSync(path.join(root, 'infra/terraform/modules/prod-pipeline/buildspec/deploy.yml.tftpl'), 'utf8');
  assert.ok(spec.includes('${indent(8, guard_sh)}'));
  assert.ok(!spec.includes('--refuse-guarded'));
});
