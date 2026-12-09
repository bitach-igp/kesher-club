# Production bootstrap (T-0046)

A fresh staging or production database is schema only. This one-off command creates the few rows that nothing else can
create. It only inserts what is missing, so running it twice is safe: the second run reports everything as existing and
writes nothing.

## What it does

It creates the club's **system ledger accounts**, owned by the system party, one per currency (USD and ILS):

| Kind | Read by |
|---|---|
| `fx_position` | FX, p2p send, loads, closure, card authorisation (`club_jit` cannot insert into `ledger.account`, T-0413) and settlement |
| `fee_income` | the same, plus add-on orders |
| `partner_settlement` | deposits, loads, closure, card settlement, payouts |
| `addon_payable` | add-on orders |
| `suspense` | a load to a closed member's purse, held until the payer is refunded (T-1351) |

That is every kind the code asks `systemAccount(` / `findSystemAccount(` for, ten accounts. (`suspense` is also an ops case kind.)
`payout_reserve` and `institution_master` are per institution (created with the institution), and nothing posts to
`interchange_income`, so none of those exist as a system account. A test lists the source and fails when the code starts
asking for a kind this list lacks. The idempotency key of each insert is the table's own key (`ledger.account`: owner, type,
currency), so a re-run, or two runs at once, change nothing, and of two racing runs exactly one reports an account as created.

It then reads, without writing, how many of the seven legal document kinds have a version and how many plans exist, and
prints them.

## What it will NOT do

- **Create the first Zuz admin.** The owner decided (T-0072) that the first Zuz admin lives only in the identity provider:
  no stored Zuz-admin record, nothing to build. A Zuz admin has no database account. Staff sign in by SSO and the API
  verifies a token the admin console signs (`staff-token.ts`); the identity provider decides who is an admin. A stored record
  would have the same first-admin problem (who approves the first one?). T-0924's `staff_grant` approval is something else: it
  makes a signed-up *member* staff of an *institution* (`org.staff`). So `--admin-email` is required, validated and printed
  masked, and nothing is stored. See "First admin" below.
- **Create legal documents.** The owner decided (T-0072) that legal documents get no draft state and no migration. Legal text is
  counsel's and is published only through the admin console (propose, then a second admin approves; T-0065). Nothing is seeded:
  a fresh database has no legal versions until counsel's text is published, and the bootstrap only counts them.
- **Create plans or prices.** An empty `billing.plan` is the catalogue the A13 propose/approve flow (two finance members)
  starts from.
- Write an audit entry. `AuditService.record` locks `audit.entry` in `SHARE ROW EXCLUSIVE` mode, which `club_app` (select and
  insert) may not do; the task's log lines are the record of this one-off.
- Run in `development`, `test` or `preview` (use the demo seed there). It accepts `APP_ENV` `staging` or `prod` only;
  `production` is not a value the API's config allows either.

## First admin (documented step, no code)

Do this once, after the first apply and before anyone needs the console:

1. In the identity provider (AWS IAM Identity Center), create the person and assign them to the admin console's Identity Center
   application, plus VPN access (`infra/terraform/README.md` step 6; the admin app is reachable only through the VPN). The API
   treats every verified console-signed staff token as an admin; the `roles` claim only adds compliance, finance or ops. Add
   those claims only where a person needs them. No specific IdP group is required.
2. Have them sign in to the admin console through SSO and confirm the console loads and they can propose.
3. Add the second admin the same way. From then on every proposal needs a second, different person to approve (legal publish,
   flag flip), so the club needs at least two before the first legal text can be published. Plan price proposals are finance's
   (A13): they need two members with the finance role claim.

Nothing in the database changes in any of these steps.

## Legal text: published via the console, nothing seeded

Counsel's text for each of the seven document kinds is entered through the admin console: one admin proposes, a second approves,
and only then does a version go live. The bootstrap creates no legal document and there is no draft state to park one in; the
legal line it prints is a read-only count and is expected to say `0 of 7` on a fresh database.

## Run it

Run it right after the first apply (the migrate task has run), before traffic is sent to the services. It uses the api task definition (image,
`DATABASE_URL`, `PGPASSWORD` from `db-app-password`, `APP_ENV`), so it connects as `club_app`, with a command override. The
container is named like the task family, `zuz-<env>-api-<market>`; the system accounts are not per market, run it once.

```sh
aws ecs run-task --cluster zuz-<env> --launch-type FARGATE \
  --task-definition zuz-<env>-api-il \
  --network-configuration '{"awsvpcConfiguration":{"subnets":[<private subnets>],"securityGroups":[<api security group>],"assignPublicIp":"DISABLED"}}' \
  --overrides '{"containerOverrides":[{"name":"zuz-<env>-api-il","command":["node","--experimental-strip-types","--disable-warning=ExperimentalWarning","src/bootstrap/index.ts","--admin-email","<address>"]}]}'
```

`<env>` is `staging` or `prod`. `<api security group>` is not a root output: take the security group of the api service, for example `aws ecs describe-services --cluster zuz-<env> --services zuz-<env>-api-il --query 'services[0].networkConfiguration.awsvpcConfiguration'` (subnets and security groups together), or `module.api["il"]`'s security group id in the Terraform state.

The admin address is a command argument, so it is visible unmasked in the task's overrides (`describe-tasks`), in the ECS console and in CloudTrail (`RunTask`). The command prints it only masked and stores it nowhere; treat the address as an ordinary work e-mail, not a secret.

From a checkout, `pnpm --filter @zuz/api bootstrap --admin-email <address>` runs the same file (no `--` is needed; one is tolerated). The working directory is the image's `/app/apps/api`. The task terminates by itself; it does
not start a server. A Terraform one-off task definition is not part of this card.

## Verify

1. The log group `/zuz/zuz-<env>-api-il` has one `created` line per account on the first run (ten) and `done` with
   `created: 10`. The task's stop code is `EssentialContainerExited` with exit code 0.
2. Run it again: `done` with `created: 0, existing: 10`. A database bootstrapped before T-1351 gets its two `suspense` accounts on a re-run: `created: 2, existing: 8`.
3. In `psql` as `club_readonly`: `select type, currency from ledger.account where owner_party_id = '00000000-0000-7000-8000-000000000000' order by 1, 2;` shows ten rows.
4. A refused run (wrong `APP_ENV`, missing `DATABASE_URL`, missing or unknown argument) exits 1 with one `failed` line. A
   database failure prints only the error class and its code (a SQLSTATE such as `28P01`, or `ECONNREFUSED`), never its
   text. Nothing prints the database URL, the password, an argument's value or the unmasked address.
