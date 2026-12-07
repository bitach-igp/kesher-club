# Running GitHub Actions on a self-hosted runner

T-1203 (owner decision 2026-12-07): the organisation's 2,000 included Actions minutes ran out, and minutes on a self-hosted runner are
not billed. Every job in `.github/workflows/` reads its runner from the repository variable `CI_RUNS_ON`:

```yaml
runs-on: ${{ fromJSON(vars.CI_RUNS_ON || '"ubuntu-latest"') }}
```

With the variable unset, nothing changes (GitHub-hosted `ubuntu-latest`). With it set, the jobs go to the machine this page sets up.
Switching is a settings change, not a code change, and it is reversed the same way. `tools/release/runs-on.test.mjs` fails if a job
does not follow this rule and is not on the exception list below.

## Owner steps

1. **Create the VM.** Any cloud or a spare box: Ubuntu 24.04 LTS, x86_64, 4 vCPU, 8 GB RAM, a disk of 80 GB or more, a public IP
   for outbound traffic. SSH key login only (no password login); in the cloud firewall / security group allow inbound SSH (22) from
   your own address only and nothing else. Use this machine for nothing but CI.
2. **Get a registration token.** GitHub, `bitach-igp/zuzime` → Settings → Actions → Runners → New self-hosted runner → Linux, x64.
   Copy the token from the `./config.sh --url … --token XXXX` line (it is valid for one hour; one token registers every instance).
   Ignore the rest of that page's commands: the script does them.
3. **Run the bootstrap** as root on the VM, from a checkout or a copy of `tools/runner/setup.sh`:

   ```sh
   sudo bash setup.sh <TOKEN>        # 3 runner instances; `sudo bash setup.sh <TOKEN> 2` for two
   ```

   It takes about five minutes. It is safe to run again (for example after adding instances, with a fresh token): it skips
   instances already registered.
4. **Check** Settings → Actions → Runners: `<host>-zuz-1`, `-2` and `-3` are `Idle`, with the labels `self-hosted`, `Linux`, `X64`,
   `zuz` (and `zuz-serial` on instance 1).
5. **Switch CI over.** Settings → Secrets and variables → Actions → Variables → New repository variable:
   name `CI_RUNS_ON`, value exactly

   ```json
   ["self-hosted","linux","x64","zuz"]
   ```

   The next run of every workflow below uses the runner. Re-run a PR's checks to confirm.

**Roll back:** delete the `CI_RUNS_ON` variable (or the runner stops answering: jobs then wait in the queue until it is back or the
variable is gone). Nothing in the repository changes either way. To retire the machine, remove the runners on the Runners page,
then delete the VM.

## What the bootstrap installs (`tools/runner/setup.sh`)

- A `runner` user with no password and no sudo, in the `docker` group only. Three runner instances in
  `/home/runner/actions-runner-{1,2,3}`, each a systemd service, each running one job at a time. Instance 1 also carries the label
  `zuz-serial`.
- The Actions runner v2.338.0, checked against the SHA-256 GitHub publishes; it then updates itself as GitHub releases new versions.
- Docker Engine from Docker's apt repository (key fingerprint checked), with Buildx. Postgres **service containers**, `container:`
  jobs (Semgrep) and Docker builds (preview images) work as on a GitHub-hosted runner, because Docker is installed. Published
  container ports bind to `127.0.0.1` (Docker's own firewall rules bypass ufw, so `5432:5432` would otherwise face the internet).
- The tools the workflows call that a GitHub-hosted image has preinstalled: git, curl, jq, zip/unzip, build-essential, `psql` /
  `pg_isready`, the GitHub CLI (`gh`, from GitHub's apt repository) and the AWS CLI v2 (pinned version and digest). Node, pnpm,
  Python, Terraform and k6 are fetched per job by their setup actions, as before.
- A job-completed hook (`/opt/zuz-runner/job-completed.sh`, set as `ACTIONS_RUNNER_HOOK_JOB_COMPLETED`): after every job it empties
  that instance's `_work` directory (checkout, tool cache, downloaded actions; files containers wrote as root are removed through
  Docker) and removes leftover containers that mounted it, so the next job starts clean.
- `unattended-upgrades` (security updates), `ufw` allowing only SSH inbound, and a nightly 03:17 `docker system prune -af --volumes`.
- `/usr/local/bin` is made writable by the `runner` group, because ci.yml's `postgres` and `tfsec` jobs `install` atlas and tfsec
  there as on a hosted runner. This grants nothing new: the docker group is already root-equivalent on the machine.

No AWS credential and no secret is stored on the machine; the only credential on disk is each runner's own registration.

## Which jobs move, and which stay on GitHub-hosted runners

Moves (variable form): every job of `ci.yml`, `preview.yml`, `terraform-plan.yml`, `sandbox-contract.yml` and `loadtest.yml`. These
already run any branch's code with whatever credentials they hold (a `pull_request` run executes the PR's own copy of the workflow),
so a shared machine gives a branch author nothing they did not have.

Serialised (instance 1 only, `zuz-serial`, still switched by `CI_RUNS_ON`): `ci.yml:postgres` (its service publishes host port
5432; a second copy at once would collide), `ci.yml:openapi` (fixed path `/tmp/base-openapi.yaml`) and `ci.yml:tfsec` (installs into
`/usr/local/bin`). Two PRs' copies of these jobs queue for instance 1 instead of failing.

Stays on `ubuntu-latest` (a fresh VM per run, never shared with pull-request code):

| Job | Why |
| --- | --- |
| `deploy.yml:verify` | first job of the prod deploy chain; its result gates the job that assumes the prod CI role |
| `deploy.yml:deploy` | assumes the prod CI role (OIDC subject `environment:prod`) behind the prod approval |
| `deploy-web.yml:deploy` | assumes the prod CI role and publishes the prod web site |
| `release.yml:resolve` | decides which commit becomes a release image; a tampered host could hand the build a commit not on `main` |
| `release.yml:image` | builds and pushes the images prod runs; a shared Docker daemon and layer cache could poison them |
| `release.yml:summary` | part of the release chain; kept with it so `release.yml` is one trust domain |
| `mobile-build.yml:build` | reads the `mobile-prod` environment's `EXPO_TOKEN` and submits store builds |

PR code on the self-hosted machine is root-equivalent there (docker group) and could leave something behind for a later job; a
job holding production credentials must therefore never run there. These seven jobs are manual and short, but they still use hosted
minutes: while the included minutes are exhausted they will not start until the monthly reset, unless the organisation sets a small
Actions budget (Settings → Billing and plans → Budgets).

## Security notes

- **The repository is private, and PR code runs on this machine.** Anyone who can push a branch can run arbitrary commands there.
  Keep the VM dedicated to CI, never log in to other services from it, and never put production credentials, cloud keys or personal
  files on it.
- **Forks.** On a private repository, workflows from fork pull requests do not run unless allowed. Check: Settings → Actions →
  General → *Fork pull request workflows in private repositories*: "Run workflows from fork pull requests" stays **unchecked**; and
  Settings → General → *Allow forking* (and the organisation's *Repository forking* policy) is off if no one needs forks.
- **Runner access.** The runners are registered to this repository only (not an organisation runner group), so no other repository
  can send jobs to them.
- **Updates.** Ubuntu security updates install themselves; the runner updates itself. Re-run `setup.sh` (with a new token only if
  you add instances) to pick up Docker and tool upgrades; it restarts Docker, so do it when no job is running.
- **Disk.** If the disk fills, `docker system prune -af --volumes` by hand, or grow the disk; the nightly prune normally keeps it in
  check.
