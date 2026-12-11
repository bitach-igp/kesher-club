Task: T-1351 · Branch: claude/t-1351-bootstrap-handoff · Needs: secrets
Why: T-1351 books a closed member's load to the system `suspense` account, and the production bootstrap now creates it (`suspense` USD and ILS). A database bootstrapped before T-1351 lacks those two rows, and the run uses the owner's AWS credentials, which the cloud session must never touch.
Scope: **staging only.** The checker never runs this against `prod` (no production change from a handoff); the prod run is Zvi's, by hand, with the same steps and `zuz-prod`, or simply the first prod bootstrap if prod has not been bootstrapped yet (it creates all ten accounts).
Steps (from repo root, PowerShell on Windows):
1. `aws ecs describe-clusters --clusters zuz-staging --query "clusters[0].status" --output text`
   If this does not print `ACTIVE`, stop here and report "staging not deployed yet; nothing to do" (the first bootstrap creates `suspense` with the rest).
2. `$net = aws ecs describe-services --cluster zuz-staging --services zuz-staging-api-il --query "services[0].networkConfiguration" --output json`
3. `$ov = '{"containerOverrides":[{"name":"zuz-staging-api-il","command":["node","--experimental-strip-types","--disable-warning=ExperimentalWarning","src/bootstrap/index.ts"]}]}'`
4. `aws ecs run-task --cluster zuz-staging --launch-type FARGATE --task-definition zuz-staging-api-il --network-configuration "$net" --overrides $ov --query "tasks[0].taskArn" --output text`
5. Wait for the task to stop: `aws ecs wait tasks-stopped --cluster zuz-staging --tasks <taskArn from step 4>`
6. `aws ecs describe-tasks --cluster zuz-staging --tasks <taskArn> --query "tasks[0].containers[0].exitCode"`
7. `aws logs tail /zuz/zuz-staging-api-il --since 15m --format short | Select-String '"service":"bootstrap"'`
Expected: exit code `0`; the log shows `created` lines for `system account suspense USD` and `system account suspense ILS` (and every other account as existing), then `done` with `created: 2, existing: 8`. On a database bootstrapped after T-1351: `created: 0, existing: 10`.
Report back: the exit code and the bootstrap log lines from step 7 (they hold no secret: the command prints no URL, password or address).

## Blocked
2026-12-10: not run. Every step uses the owner's AWS credentials (ecs run-task, logs) against staging; the checker never touches AWS. Zvi runs these by hand (staging, then prod with zuz-prod, or the first prod bootstrap).
