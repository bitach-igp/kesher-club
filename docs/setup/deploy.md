# Deploying an environment (T-0050)

`.github/workflows/deploy.yml` rolls one release tag onto staging or prod. Run it from `main` (Actions tab, deploy, Run workflow, "Use workflow from: main"):

```sh
gh workflow run deploy.yml --repo bitach-igp/zuzime --ref main -f environment=staging -f image_tag=sha-0123456789ab
```

`image_tag` is the tag `release.yml` printed (`sha-` and 12 lowercase hex characters); anything else is refused before AWS is touched. The infrastructure code
that is applied is `main`'s, the images are the tag's: deploying an older tag runs old images on today's Terraform, which is what a rollback is.

**A deploy and a rollback take a tag; the images come from that tag's release record (T-0088).** The tag names the release, never the
image: `verify` reads `/zuz/release/images/<tag>` (club-shared, written once by `release.yml`'s record job as the release role, never
overwritten, T-0087, `docs/setup/release.md`, "The release record") and every image runs as `<ecr_registry>/zuz/<repo>@<digest>` from it:
Terraform's `image_digests` (keyed by repository: `api`, `worker`, `admin`, `console`, `migrate`; the jit service runs `zuz/api` by the
`api` digest), the migrate check and the service check. The tag still goes to Terraform as `image_tag` for `IMAGE_TAG` (the API reports
it, T-0095), the smoke's `--expected-tag` and the `/zuz/<env>/deployed-image-tag` records, which therefore stay tag-based: a tag resolves to
digests only through its record, so "staging ran this tag" means "staging ran these digests".

## What a run does

The decisions are small scripts in `tools/release/deploy/` that the workflow calls and `tools/release/deploy-workflow.test.mjs` runs against a stub `aws`.

| # | Job / step | What |
|---|---|---|
| 1 | `verify` | The tag is valid, the run is from `main`; the release record `/zuz/release/images/<tag>` is read as the non-prod CI role (`zuz-github-ci`, the only grant it needs: `ReleaseRecordRead`, T-0087). The record must name this tag and exactly the five repositories, each `sha256:<64 hex>`, and each digest must exist (`aws ecr describe-images --repository-name zuz/<app> --image-ids imageDigest=<digest>`). No record, or any error reading it: the run fails naming the tag and the parameter ("Run release.yml for that commit first"); there is no fallback to the tag. The compact `images` JSON is the job output `digests`. |
| 2 | `deploy` starts | Runs on the GitHub environment `staging` or `prod`. For prod, GitHub holds the job until the environment's required reviewers approve and its wait timer ends. |
| 3 | prod gate (prod only, `prod-gate.sh`) | Runs once the reviewers approved, before anything changes (the `verify` job's role cannot reach prod, so the gate no longer runs there: a tag that has not soaked now fails after the approval, not before it). The tag must be one staging has run, **alone**, for an hour: staging has no `/zuz/staging/deploy-in-progress` marker, `/zuz/staging/deployed-image-tag` names this tag, and that parameter was last written at least 3600 seconds ago (its own `LastModifiedDate`). Staging's record is read through the staging deploy role, prod's own history through the prod deploy role; any read error other than "no such parameter" (AccessDenied...) fails the gate. One exception, for rollback: a tag in the history of prod's own `deployed-image-tag` (written only after a deploy passed its smoke suite) needs no staging soak. |
| 4 | credentials | The environment's CI role through GitHub OIDC, no access key anywhere (T-0070): `AWS_CI_ROLE_PROD_ARN` for prod (since T-0074 it trusts no GitHub OIDC subject in any shape, whatever the repository's subject template, so the prod path fails here: `docs/setup/release.md`, "OIDC subject"; prod deploys go through the AWS pipeline, T-0096), **`AWS_STAGING_DEPLOY_ROLE_ARN`** for staging (T-0090: `zuz-github-staging-deploy`, T-0076, which trusts exactly one subject, `deploy.yml` on `environment:staging` from `main`; the check step refuses a staging run whose variable is unset or equal to `AWS_CI_ROLE_ARN` or `AWS_CI_ROLE_PROD_ARN`, so the job never falls back to the non-prod role), and `AWS_CI_ROLE_ARN` for `verify` only (which has no environment; that role reaches no prod role and, since T-0074, trusts only named workflows: here `deploy.yml` run from `main`; the subject shapes are inferred and verified by the owner before any apply). Terraform's providers then assume `zuz-deploy` in the environment's account. The AWS CLI steps use a profile chained to the same deploy role (`--profile deploy`); on staging the record writes use a third profile, `record` (`zuz-deploy-record`, rows 6 and 12). |
| 5 | checks | Before any AWS call, `needs.verify.outputs.digests` is checked again (the same shape) and written to `digests.auto.tfvars.json` (`{"image_digests": …}`) in the root; both plans below still pass `-var image_tag=<tag>`. Secrets and variables are present (`PAGER_ENDPOINT` must be an `https://` URL on **both** environments: the roots take `pager_endpoint` with no default and `modules/alarms` requires https). `check-account.sh` then proves that Terraform's account (`account_id` and `shared_account_id` in `TERRAFORM_VARS`), the CLI's `deploy` profile (built from `AWS_*_ACCOUNT_ID`) and the repository variables all name the same accounts, before anything changes. |
| 6 | previous tag, guarded set, in-progress mark | `/zuz/<env>/deployed-image-tag` is read through `deploy` (`none` on a first deploy). `terraform init`. **Staging only, the guarded-set check (T-0076 decision (e), T-0090):** the whole root is planned with the full plan's inputs (`guard.tfplan`, never applied) and `check-plan.sh --refuse-guarded` fails the run if the plan would create, update, replace or delete any of `zuz-deploy`, its policies, `zuz-deploy-record`, its policy or the boundary ("The guarded set" below). Then `/zuz/<env>/deploy-in-progress` is set to the tag, on staging through `zuz-deploy-record` (`--profile record`, `--type String`), on prod through `deploy`. The mark comes after the check, so a refused deploy leaves no mark. It stays if the deploy dies later and is cleared only by the success record, so a record left by an earlier success is not trusted while a later deploy is unsettled. |
| 7 | migrate plan | A plan limited to `module.migrate` (`-target`), written to the job summary. `check-plan.sh` reads it as JSON and fails if it changes anything outside the module. |
| 8 | migrate apply and run | The targeted plan is applied (a new revision of the migrate task definition, running `zuz/migrate@<record's migrate digest>`), then `run-migrate.sh` verifies that revision runs exactly that digest (a tag or another digest is refused), starts it with `aws ecs run-task` and the network configuration from `terraform output migrate_task`, and waits (30 minutes at most). It **fails the deploy unless the container exits 0**. A failed `describe-tasks` is retried five times; if the script ends for any reason before the task stopped (polling gave up, the deadline, a cancelled run) it stops the task, so a re-run never starts a second migration beside a first. No service has been touched yet. |
| 9 | whole-root plan and apply | Planned after step 8, so the saved plan is not stale; shown in the job summary; the saved plan (`-out`) is what is applied, with no `-auto-approve`. This is the step that rolls the services. |
| 10 | stability | `check-services.sh`: `aws ecs wait services-stable` for each service in `terraform output ecs_service_names` (api, jit and worker per market, admin, console), then each service must have a single `COMPLETED` deployment whose task definition runs only images `…/zuz/<repo>@<digest>` with the digest the record holds for `<repo>`, the repository parsed from the image, never the service name (the jit service is `zuz/api@<api digest>`); a tag, another repository's digest or a repository outside the five fails. The wait alone is not enough: the circuit breaker in `modules/ecs-service` rolls a failed task set back, and a rolled-back service is "stable" too. |
| 11 | smoke | `tools/smoke/index.mjs` for each market (the non-strict command in the next section; admin and the portal once, with the IL market), with `--expected-tag`; then once more against `https://api.<domain>` (`terraform output hosts`, key `api`; T-1174: the public API host of the apps and the token issuer, an alias of the IL API in phase 1; its record is created by the apply in step 9), API only. On failure the run fails and the message names the previous tag (or says there is none to roll back to). |
| 12 | record | Only when everything above passed: `aws ssm put-parameter --type String --overwrite` writes `/zuz/<env>/deployed-image-tag` (the tag) and `/zuz/<env>/deployed-at` (UTC time), then the in-progress mark is deleted. On staging all three go through `zuz-deploy-record` (`--profile record`, T-0090), the only role that may write staging's record (T-0089); prod's go through `deploy` until T-0079 removes the prod path from GitHub. The record stays `String`, never `SecureString`. |

A failure after step 9 ends with a summary that names the previous tag and how to roll back. A failure before it ends with "nothing rolled": the services were not applied, so there is nothing to roll back.

### Sessions

A role assumed from OIDC lasts an hour, and the CLI deploy-role profile is chained from it and cannot outlive it. The workflow therefore takes a new OIDC session before the migration, before the whole-root plan and apply, and before the service wait; each stretch (the migration is capped at 30 minutes) fits in one. A single stability wait is capped at 10 minutes per service by the CLI waiter.

## Why migrate first, and how the order is enforced

One `terraform apply` creates the new migrate task definition and rolls the services in the same run, and Terraform gives no way to run a task between two
resources of one apply. Two applies are needed, and the first must be unable to roll a service. So the migration is a **targeted apply of `module.migrate`**
(its task definition is the only thing that changes with the tag), then the task runs, then the whole root is planned and applied. Choices:

- The targeted plan is saved and applied as a plan, and its JSON is checked: any change to a resource outside `module.migrate.` fails the run before apply. A targeted
  apply is otherwise how a service could roll early, so the check is what makes the order a guarantee. If it trips (for example, a change to the secrets or network
  that the migrate module depends on is waiting on `main`), apply that change by hand first (`infra/terraform/README.md`), then run the workflow again.
- The whole-root plan is made after the targeted apply, because a plan saved before it would be stale and Terraform would refuse it.
- The migrate task runs the exact task definition revision it just verified (`zuz/migrate@<digest>`, T-0088), not "the latest".
- If the migration fails, no service has rolled; the schema may be partly ahead, which is safe: the steps are idempotent and re-runnable (`docs/setup/database.md`), and
  migrations are expand-only (`db/README.md`), so the running (old) services keep working on it.
- If a later step fails, the newer schema stays. Old and new images both run on it for the same reason.

The first apply of an environment (the Organization-created role, secrets not yet loaded, no ECS cluster) is not a deploy: do it by hand per `infra/terraform/README.md`.
This workflow needs the environment to exist, including the `migrate_task` and `ecs_service_names` outputs (the latter is added to the state by the first apply after T-0050).

## Roll back

Rolling back is the same workflow with the previous tag: environment `<env>`, `image_tag` = the tag the failed run printed. That tag's release record still exists
(records are never overwritten or deleted, and release images are kept), so the rollback runs the digests it recorded (T-0088). Read the tag:
`aws ssm get-parameter --name /zuz/<env>/deployed-image-tag`; older values: `aws ssm get-parameter-history --name /zuz/<env>/deployed-image-tag`).
The migrate task runs again (nothing to do, it is idempotent), the services roll back to the old images, smoke runs. Migrations are expand-only, so the old
image runs on the newer schema; a **contract** migration ships one release after the code stopped reading the old shape, which is what keeps this true. Prod accepts the
old tag without a new staging soak because prod already ran it (step 2). If a deploy was stopped halfway by the circuit breaker, the services already
rolled themselves back; deploy again with the previous tag to make the SSM record and the Terraform state agree.

## Human steps (once)

These need an owner or admin; the workflow cannot do them. Nothing was verified against AWS or GitHub when the workflow was written.

1. **GitHub environments** (Settings, Environments). Create `staging` and `prod`. On both, restrict deployment branches to `main`.
   On `prod`: **Required reviewers** (at least two people other than whoever starts the run; enable "Prevent self-review") and a **Wait timer** (for example 30 minutes, the
   window to read the posted plan of a staging deploy and cancel). Staging has no reviewers. The prod branch restriction matters for security, not only tidiness (step 5).
2. **Repository variables** (Settings, Secrets and variables, Actions): `AWS_CI_ROLE_ARN`, **`AWS_CI_ROLE_PROD_ARN`** (T-0070, `envs/shared` output `ci_prod_role_arn`), **`AWS_STAGING_DEPLOY_ROLE_ARN`** (T-0090, `envs/shared` output `staging_deploy_role_arn`; set it last in the roll-out of `docs/setup/release.md`, "Roll-out of the staging deploy record": until it exists every staging deploy stops at its check step, before any AWS call), `AWS_SHARED_ACCOUNT_ID`, `AWS_STAGING_ACCOUNT_ID` (all from `docs/setup/release.md`) and
   **`AWS_PROD_ACCOUNT_ID`**, new: `terraform output -json member_account_ids | jq -r .prod` in `envs/shared`.
3. **Environment variable `TERRAFORM_VARS`** on each GitHub environment: the root's required Terraform variables as HCL, one per line, no secrets
   (`account_id`, `shared_account_id`, `hosted_zone_id`, `ecr_registry`, (staging also `preview_ecr_registry`, T-1319, which also goes in the repository variable `TERRAFORM_VARS_STAGING` with `ecr_registry` set to the replica host) `locked_backup_vault_arn`, `temporal_address`, `temporal_namespace`, `admin_oidc_issuer`,
   `admin_oidc_client_id`, `admin_oidc_jwks_url`, and any default you override, such as `domain`). The workflow writes it to `deploy.auto.tfvars`; `image_tag` is passed on the command line and wins. Never put `image_digests` in it: the workflow writes that from the release record (`digests.auto.tfvars.json`, which loads after `deploy.auto.tfvars` and wins).
4. **Environment secret `PAGER_ENDPOINT`** on **both** `staging` and `prod`: the pager integration's `https://` URL (both roots take `pager_endpoint` with no default and `modules/alarms` requires https). The workflow passes it as `TF_VAR_pager_endpoint` and refuses to start without it.
5. **Deploy roles.** `zuz-deploy` exists in each member account once the root was applied by hand (it is `PowerUserAccess` plus IAM on `zuz-*` roles, so it already may
   `ssm:PutParameter` on `/zuz/<env>/*`, run ECS tasks and pass the migrate execution role). **Who may assume them (T-0070):** prod's `zuz-deploy` trusts only
   `zuz-github-ci-prod`. Under T-0070 AWS issued it only to a job whose OIDC subject was `environment:prod`, so the `prod`
   environment's rules (required reviewers, wait timer, deployment branches) decided who got that subject. Since T-0074 `zuz-github-ci-prod` trusts no GitHub subject at all
   (an `Allow` for the account root alone, overridden by a `Deny` of every principal; independent of the subject template), so GitHub has no prod path; prod's gate is the AWS pipeline's approval (T-0096, T-0078), `docs/setup/release.md`, "OIDC subject". **Staging (T-0076, T-0089, T-0039, T-0090):** staging's `zuz-deploy` may be assumed by `zuz-github-ci` (previews from pull requests, `deploy-web.yml`, `verify`'s role), `zuz-github-ci-prod` (the prod gate reads staging's record) and `zuz-github-staging-deploy` (this workflow's staging job). Staging's **`zuz-deploy-record`**, the only role that may write `/zuz/staging/deployed-image-tag`, `deployed-at` and `deploy-in-progress`, may be assumed by `zuz-github-staging-deploy` alone; `zuz-deploy` carries an explicit deny of those writes and of every change to `zuz-deploy-record` (`zuz-deploy-guard`), cannot edit itself, its policies or the boundary (T-0039), and the organization SCP denies the writes to every principal in a member account except `zuz-deploy-record` (`ProtectStagingDeployRecord`). So a pull-request job, which still reaches `zuz-deploy`, can disturb staging but cannot write the record the soak gate reads. Not yet: none of this binds until the roll-out in `docs/setup/release.md` is applied. **And it is not the same as "a pull request cannot reach prod":** the `prod` environment's "Deployment branches:
   main only" and required reviewers are load bearing (set them, step 1; "Allow administrators to bypass" off), a deleted or renamed `prod` environment is recreated unprotected by any
   workflow that names it, and a pull request job can push an image under an unreleased commit's tag (T-0075). `docs/setup/release.md`, "Two CI roles", lists these with the roll-outs (they need an AWS admin and a fixed order).
6. Actions minutes (a run with none fails every job at once).

## No record, no deploy (T-0088)

`verify` never falls back to the tag. A missing record, an unreadable one (`AccessDenied`, for example `envs/shared` not yet applied with
T-0087's `ReleaseRecordRead`), a record of another tag, other keys, a malformed digest or a digest not in ECR each fail the run with a
message naming the tag and `/zuz/release/images/<tag>`, before anything changes. This is deliberate: `release.yml` writes the record only
after every image passed its scan gate, so a release that failed a gate (its images pushed, no record) must never be deployable; an
immutable repository does not make such an image safe. The roots and the workflow ship together, so no deploy plans without digests.

**Roll-out (owner):** apply `envs/shared` with T-0087's grants before the first deploy (`docs/setup/release.md`, "The release record");
deploy only tags whose `release.yml` run is green and printed its digests. If a deploy says "Run release.yml for that commit first", do
that (or pick a tag whose release finished).

Prod: `zuz-github-ci-prod` trusts no GitHub subject (T-0074), so `deploy.yml`'s prod path stops at its credentials step, as before.
Prod's own path to the digests is the AWS pipeline's deploy build (T-0096): it reads `/zuz/release/images/<IMAGE_TAG>` after assuming
`zuz-github-ci-prod`, which lives in club-shared next to the record and already holds `ReleaseRecordRead` (T-0087), so no cross-account
parameter sharing (which Standard-tier parameters do not support) is needed.

## The guarded set (T-0076 decision (e), T-0090)

Staging's `zuz-deploy-record` and its policy, `zuz-deploy` and its policies (`zuz-iam-scope`, `zuz-deploy-guard`, the
`PowerUserAccess` attachment) and the permissions boundary `zuz-deploy-boundary` are the guarded set. `zuz-deploy`, which this
workflow's Terraform runs as, is denied every change to them (T-0089, T-0039), so they are created and changed only by an operator
apply of `envs/staging` (`-var assume_role_name=OrganizationAccountAccessRole`, `infra/terraform/README.md`). **The rule: when a
change to the guarded set merges, an operator applies `envs/staging` before the next deploy.** Until then every staging deploy stops at
the step "Refuse a deploy that would change the guarded set", which comes after `terraform init` and before the in-progress mark, the
migration and anything else that changes:

```
Error: This deploy would change the guarded set (aws_iam_role_policy.deploy_guard[0]). An operator applies envs/staging first (infra/terraform/README.md); then run this workflow again.
```

Nothing was migrated, rolled or marked: apply `envs/staging` as an operator (read its plan: the guarded addresses named in the error
should be the only surprises), then run the deploy again. The check matches a resource by type and name in the root module at any
index (`check-plan.sh` lists the addresses; a test fails if one of them no longer exists in `envs/staging`). Because it compares the
plan with the live roles, it also stops a deploy when someone changed a guarded role outside Terraform (for example `zuz-deploy-record`'s
trust): the operator apply reverts that, after the operator has looked at who made the change (CloudTrail). Prod has no such step:
prod's deploy role is not guarded yet (T-0079 removes the prod path from GitHub).

## A stuck deploy-in-progress mark

A deploy that dies after the mark (step 6) leaves `/zuz/<env>/deploy-in-progress`, and the prod gate refuses staging while it stands.
On staging the normal way to clear it is **a successful staging deploy**: its record step deletes it through `zuz-deploy-record` (a
rollback deploy of the previous tag counts). An operator's `aws ssm delete-parameter` is refused while T-0089's SCP statement
`ProtectStagingDeployRecord` stands: an SCP binds every principal in the member account, `OrganizationAccountAccessRole` included, and
only `zuz-deploy-record` is exempt (and only `zuz-github-staging-deploy` may assume it). When the marker is stuck and no staging deploy
can succeed (OIDC broken, or the guarded-set check refusing until an operator apply that cannot be made):

1. a reviewed pull request to `envs/shared` removes or relaxes `ProtectStagingDeployRecord` (for example, exempting
   `OrganizationAccountAccessRole` in the staging account), applied from club-shared, the organization's management account, which SCPs
   do not bind;
2. an operator in the staging account deletes `/zuz/staging/deploy-in-progress` (`aws ssm delete-parameter`) after checking what
   state staging is in;
3. a second reviewed pull request reverts the SCP change, applied the same way;
4. the operator confirms in the organization CloudTrail the `UpdatePolicy` calls, the `DeleteParameter` and who made each.

Every step is a reviewed change or an API call in the organization trail, so the whole sequence is audited; the SCP is relaxed only
between steps 1 and 3. On prod (no SCP statement), delete the parameter only after checking what state prod is in.

## Not covered

- The workflow checks that the record's images exist, not that the release's scan gate passed (a failed gate leaves its image in ECR, though the
  record is written only after every gate passed, so a record's digests passed it). Deploy only a tag whose `release.yml` run is green.
- Blue/green traffic shifting. Services roll in place (min 100 percent, max 200 percent) behind the circuit breaker.
- `--strict` smoke: see the next section.
- A stale `deploy-in-progress` mark: see "A stuck deploy-in-progress mark" below.
- Credentials: see Sessions above.

## Smoke test of a deployed environment

`tools/smoke` (T-0051) answers one question after a deploy: does this environment work. It is plain Node (22 or later, no install step).
It talks to the environment over HTTPS only, sends GET, HEAD and deliberately invalid requests, and never creates data. It stops at the
first failure, names the check and exits 1.

### Run it

A command that can pass today (the tag and OpenAPI checks skip, and the console check is left out until a console image is deployed: it serves `/healthz` since T-0047):

```sh
node tools/smoke/index.mjs \
  --base-url https://api-il.staging.<domain> \
  --jit-url https://jit-il.staging.<domain> \
  --admin-url https://admin.staging.<domain> \
  --web-url https://app.staging.<domain>
```

The strict gate the card aims at, which **cannot pass today**:

```sh
node tools/smoke/index.mjs --strict \
  --base-url https://api-il.staging.<domain> --jit-url https://jit-il.staging.<domain> \
  --admin-url https://admin.staging.<domain> --console-url https://console.staging.<domain> \
  --web-url https://app.staging.<domain> --openapi-url https://api-il.staging.<domain>/<openapi path> \
  --expected-tag sha-0123456789ab
```

It fails today for two reasons, each a follow-up: `api-tag` skips because the API reports no deployed tag; and `openapi-operations`
has no document to read because the API serves none. `console-healthz` passes once the console image from T-0047 is deployed.
`webhook-bad-signature` also skips (so fails under `--strict`) while the flag `institutions.usBanking` is off, which is its default.
Do not wire `--strict` into a deploy gate until those land.

`--base-url` is the API host and is the only required option. Every option has an environment variable, and a flag wins over it:

| Option | Variable | Meaning |
|---|---|---|
| `--base-url` | `SMOKE_BASE_URL` | the API host (`https://` origin) |
| `--jit-url` | `SMOKE_JIT_URL` | the card-authorisation host |
| `--admin-url` | `SMOKE_ADMIN_URL` | the admin host, tried from outside the VPN |
| `--console-url` | `SMOKE_CONSOLE_URL` | the institution console host |
| `--web-url` | `SMOKE_WEB_URL` | the parent portal host |
| `--openapi-url` | `SMOKE_OPENAPI_URL` | where the environment serves its OpenAPI document |
| `--expected-tag` | `SMOKE_EXPECTED_TAG` | the image tag the deploy just rolled out (`sha-<12 characters>`, `docs/setup/release.md`) |
| `--webhook-path` | `SMOKE_WEBHOOK_PATH` | the webhook route used for the bad-signature check, default `/v1/webhooks/crowded` |
| `--strict` | `SMOKE_STRICT=1` | a skipped check counts as a failure |
| `--allow-local` | `SMOKE_ALLOW_LOCAL=1` | accept `http://` for localhost, 127.0.0.1 and [::1] only (the unit tests; a developer's machine) |

Output is one line per check, `PASS`, `SKIP` or `FAIL`, then a summary. `http://` is refused for every other host, as are URLs with a
user name or password. A check whose URL was not given is skipped. `--strict` and every URL stop a skipped check from hiding a missing host. Run it from outside the VPN: the admin check needs that to mean anything. The TLS check connects
directly with `node:tls` and does not go through an HTTP proxy.

### The checks

| Check | What it does | What a pass means |
|---|---|---|
| `api-status` | `GET /v1/status` on the API host | 200, and the five capabilities (`wallet`, `card`, `p2p`, `fx`, `payouts`) each read `ok`, `degraded` or `off`. A flag that is off is not a failure; a broken body or a non-200 is. |
| `api-tag` | compares `--expected-tag` with the tag the API reports | the running build is the one just deployed. See Deviations: the API reports none today. |
| `openapi-operations` | fetches `--openapi-url` and counts operations (paths times methods) | the served document has as many operations as `contracts/openapi.yaml` in this checkout. Run it from the commit that was deployed. |
| `api-tls13-only` | `node:tls` handshake with `maxVersion: TLSv1.2`, then with `minVersion: TLSv1.3` | TLS 1.2 is refused with a protocol-version alert and TLS 1.3 is negotiated on the API host. Any other error on the first handshake (DNS, connect, certificate) is a failure: it does not show TLS 1.2 is refused. |
| `jit-health` | `GET /v1/status` on the JIT host | 200 with `{"role":"jit","status":"ok"}`: the process is the authorisation role, not a second API. |
| `admin-closed-outside-vpn` | resolves the admin host, then `GET /` | the name resolves, and the answer is 403, a refused or reset connection, or a timeout. A name that does not resolve, any other status (2xx, a redirect, 401, 404, 5xx) or any other error fails: only an explicit refusal proves the door is shut. |
| `console-healthz` | `GET /healthz` on the console host | 200. |
| `web-security-headers` | `GET /` on the web host | `Strict-Transport-Security` with max-age of at least 15552000 (180 days); `X-Content-Type-Options: nosniff`; frame protection (`X-Frame-Options` DENY or SAMEORIGIN, or a CSP `frame-ancestors`); a `Content-Security-Policy` header. A failure lists every missing one. The list is the floor for a site that serves pages; it does not judge the CSP's content. |
| `webhook-bad-signature` | POSTs one forged delivery (a wrong signature) to `--webhook-path`, after checking the path stays on the API origin | exactly 401 with problem code `invalid_signature`. A 404 (the route sits behind the flag `institutions.usBanking`, default off, and answers `FEATURE_OFF` before it looks at the signature; or the path is wrong) is a SKIP, because no refusal was proven. A 2xx or any other answer fails. That a refused delivery claims no event id (T-0207) is not visible from outside and is proved by the API's own tests, not here. |
| `money-route-needs-auth` | `GET /v1/accounts` with no bearer | 401. |

### What it can and cannot do to the environment

- The client has no PUT, PATCH or DELETE. A POST goes through one function reserved for invalid requests, and `smoke.test.mjs` records
  every request the suite makes and fails on anything else.
- It sends no credential: the client refuses an `Authorization`, `Cookie`, `X-Api-Key` or similar header, so nothing it sends can authenticate.
- The forged webhook is the one request with a side effect, and only when the route is live (flag on): the API keeps a record of
  the refused delivery for forensics (`ops.inbound_rejected`: a hash, never the body). It is not an event and moves no money.
  With the flag off the route answers 404 and stores nothing.

### Deviations from the card (T-0051)

- **The API reports no deployed tag.** `GET /v1/status` returns the capabilities and an optional incident only, and nothing sets a
  version header. `apps/api` is outside the card's files, so the tag check reads `x-zuz-version` or a `version` or `tag` field in the
  status body if the API ever sends one, and otherwise SKIPs with that message (a failure under `--strict`). A follow-up should
  have the API return its `IMAGE_TAG`.
- **The API serves no OpenAPI document.** The same reasoning: `openapi-operations` needs `--openapi-url`, and skips without it.
- **The console serves `/healthz`** (T-0047: 200 only when `CONSOLE_ENVIRONMENT` and `CONSOLE_API_URL` are valid), so `console-healthz` passes against a deployed console image.
