#!/usr/bin/env bash
# Self-hosted GitHub Actions runner bootstrap (T-1203). Run as root on a fresh Ubuntu 24.04 x86_64 VM:
#
#   sudo bash tools/runner/setup.sh <registration-token> [instances]
#
# The token comes from repo Settings -> Actions -> Runners -> New self-hosted runner (valid for one hour; one token registers every
# instance). Idempotent: a second run upgrades packages, rewrites the config files below and skips instances already registered.
# What it does: a non-root `runner` user (docker group only, no sudo); Docker Engine from Docker's apt repository; the host tools the
# workflows call (git, curl, jq, unzip, build-essential, psql, gh, AWS CLI v2); the Actions runner at a pinned version checked against its
# published SHA-256; N instances (default 3) as systemd services with labels self-hosted,linux,x64,zuz (instance 1 also `zuz-serial`, for
# the ci.yml jobs that use a fixed host port or path); a job-completed hook that wipes the instance's work directory and its stray
# containers; unattended-upgrades; ufw with SSH as the only inbound port; a nightly `docker system prune -af --volumes`.
# It stores no AWS credential and no secret: the only credential on disk is each runner's own registration (.credentials, written by
# config.sh). The registration token is passed to config.sh and never written. Owner steps: docs/setup/self-hosted-runner.md.
set -euo pipefail

# --- Pins ---------------------------------------------------------------------------------------------------------------------------
# actions/runner v2.338.0 (latest release, 2026-10-06); the SHA-256 GitHub publishes in the release notes for the linux-x64 tarball.
# The runner updates itself to newer releases once registered; this pin is only what is installed first.
RUNNER_VERSION="2.338.0"
RUNNER_SHA256="af4b794c1bc41d73d40535e3fe092a39f9679cd8d965954c2aca25a05ca41d32"
# AWS CLI v2 (preview.yml and terraform-plan.yml call `aws`; the GitHub-hosted image ships it). AWS publishes a PGP signature, not a
# digest: this SHA-256 is of the zip downloaded from awscli.amazonaws.com on 2026-12-07 (release 2026-11-17, older than 14 days).
AWSCLI_VERSION="2.41.0"
AWSCLI_SHA256="41c0e2d33e30ff34f0fcac8ec2a013d8c3b95100cf7d4bd1007302b7d4f655e5"
# Fingerprints of the apt signing keys; a downloaded key that does not match stops the script.
DOCKER_KEY_FPR="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"
GH_KEY_FPR="2C6106201985B60E6C7AC87323F3D4EA75716059"

REPO_URL="${REPO_URL:-https://github.com/bitach-igp/zuzime}"
RUNNER_USER="runner"
RUNNER_HOME="/home/${RUNNER_USER}"
HOOK_DIR="/opt/zuz-runner"
LABELS="zuz"
SERIAL_LABEL="zuz-serial"

usage() {
  echo "usage: $0 <registration-token> [instances (default 3)]" >&2
  exit 2
}

[ "$#" -ge 1 ] || usage
TOKEN="$1"
COUNT="${2:-3}"
[[ "$COUNT" =~ ^[1-9][0-9]?$ ]] || usage
[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
[ "$(uname -m)" = "x86_64" ] || { echo "x86_64 only" >&2; exit 1; }
# shellcheck source=/dev/null
. /etc/os-release
[ "${ID:-}" = "ubuntu" ] && [ "${VERSION_ID:-}" = "24.04" ] || { echo "Ubuntu 24.04 only" >&2; exit 1; }

export DEBIAN_FRONTEND=noninteractive
log() { printf '\n== %s\n' "$*"; }

# Fetch a file, then refuse it unless its SHA-256 matches. Nothing downloaded is ever piped to a shell.
fetch_verified() {
  local url="$1" sha="$2" out="$3"
  curl -fsSL --retry 3 -o "$out" "$url"
  echo "${sha}  ${out}" | sha256sum -c --quiet - || { echo "checksum mismatch for ${url}" >&2; rm -f "$out"; exit 1; }
}

# Install an apt signing key after checking its primary fingerprint.
install_key() {
  local url="$1" fpr="$2" dest="$3" tmp
  tmp="$(mktemp)"
  curl -fsSL --retry 3 -o "$tmp" "$url"
  if ! gpg --show-keys --with-colons "$tmp" 2>/dev/null | awk -F: '$1 == "fpr" { print $10; exit }' | grep -qx "$fpr"; then
    echo "unexpected signing key at ${url}" >&2
    rm -f "$tmp"
    exit 1
  fi
  if grep -q 'BEGIN PGP PUBLIC KEY BLOCK' "$tmp"; then gpg --dearmor --yes -o "$dest" <"$tmp"; else cp "$tmp" "$dest"; fi
  chmod 0644 "$dest"
  rm -f "$tmp"
}

log "base packages"
apt-get update -q
apt-get install -y -q ca-certificates curl gnupg git jq unzip zip build-essential postgresql-client \
  unattended-upgrades ufw cron
install -d -m 0755 /etc/apt/keyrings

log "Docker Engine (Docker's apt repository)"
install_key https://download.docker.com/linux/ubuntu/gpg "$DOCKER_KEY_FPR" /etc/apt/keyrings/docker.gpg
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/docker.gpg] https://download.docker.com/linux/ubuntu ${VERSION_CODENAME} stable" \
  >/etc/apt/sources.list.d/docker.list
log "GitHub CLI (GitHub's apt repository)"
install_key https://cli.github.com/packages/githubcli-archive-keyring.gpg "$GH_KEY_FPR" /etc/apt/keyrings/githubcli.gpg
echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/githubcli.gpg] https://cli.github.com/packages stable main" \
  >/etc/apt/sources.list.d/github-cli.list
apt-get update -q
apt-get install -y -q docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin gh

# Published container ports bind to 127.0.0.1 unless a job names another address: Docker's iptables rules bypass ufw, so a service
# container's `5432:5432` would otherwise be reachable from the internet while a job runs. Logs are rotated.
install -d -m 0755 /etc/docker
cat >/etc/docker/daemon.json <<'JSON'
{
  "ip": "127.0.0.1",
  "log-driver": "local",
  "log-opts": { "max-size": "20m", "max-file": "3" }
}
JSON
systemctl enable --now docker
systemctl restart docker

log "AWS CLI v${AWSCLI_VERSION}"
if ! /usr/local/bin/aws --version 2>/dev/null | grep -q "aws-cli/${AWSCLI_VERSION} "; then
  work="$(mktemp -d)"
  fetch_verified "https://awscli.amazonaws.com/awscli-exe-linux-x86_64-${AWSCLI_VERSION}.zip" "$AWSCLI_SHA256" "${work}/awscli.zip"
  unzip -q "${work}/awscli.zip" -d "$work"
  "${work}/aws/install" --update --bin-dir /usr/local/bin --install-dir /usr/local/aws-cli
  rm -rf "$work"
fi

log "user ${RUNNER_USER} (docker group only, no sudo)"
if ! id "$RUNNER_USER" >/dev/null 2>&1; then
  useradd --create-home --home-dir "$RUNNER_HOME" --shell /bin/bash "$RUNNER_USER"
fi
usermod --groups docker "$RUNNER_USER"
passwd --lock "$RUNNER_USER" >/dev/null
rm -f "/etc/sudoers.d/${RUNNER_USER}"
# ci.yml's postgres and tfsec jobs `install` atlas and tfsec into /usr/local/bin, as on a GitHub-hosted runner. Membership of the docker
# group already gives the runner user root-equivalent power over this host, so a group-writable /usr/local/bin grants nothing new.
chgrp "$RUNNER_USER" /usr/local/bin
chmod 2775 /usr/local/bin

log "job-completed hook"
install -d -m 0755 "$HOOK_DIR"
cat >"${HOOK_DIR}/job-completed.sh" <<'HOOK'
#!/usr/bin/env bash
# ACTIONS_RUNNER_HOOK_JOB_COMPLETED (T-1203): after every job, empty this instance's work directory and remove the containers that
# used it, so the next job (from any branch) starts clean. Other instances' running jobs are left alone.
set -uo pipefail
[ -n "${RUNNER_WORKSPACE:-}" ] || { echo "job-completed hook: RUNNER_WORKSPACE is not set" >&2; exit 0; }
work="$(dirname "$RUNNER_WORKSPACE")"
case "$work" in */_work) ;; *) echo "job-completed hook: unexpected work dir ${work}" >&2; exit 0 ;; esac
# Running containers that mount this instance's work dir (a `docker run -v "$PWD:..."` without --rm, a `-d` left behind).
for id in $(docker ps -q); do
  if docker inspect --format '{{range .Mounts}}{{.Source}}{{"\n"}}{{end}}' "$id" 2>/dev/null | grep -q "^${work}/"; then
    docker rm -f "$id" >/dev/null 2>&1 || true
  fi
done
docker container prune -f >/dev/null 2>&1 || true
docker network prune -f >/dev/null 2>&1 || true
# Everything under _work except the _temp directory itself (the runner still uses it while it finishes the job).
find "$work" -mindepth 1 -maxdepth 1 ! -name _temp -exec rm -rf {} + 2>/dev/null
find "$work/_temp" -mindepth 1 -maxdepth 1 -exec rm -rf {} + 2>/dev/null
# Files a container wrote as root (ZAP, semgrep) are not the runner user's to delete; remove them through Docker.
if [ -n "$(find "$work" -mindepth 1 ! -path "$work/_temp" -print -quit 2>/dev/null)" ]; then
  docker run --rm -v "${work}:/w" alpine:3.22 sh -c 'find /w -mindepth 1 -maxdepth 1 ! -name _temp -exec rm -rf {} +; find /w/_temp -mindepth 1 -maxdepth 1 -exec rm -rf {} +' \
    >/dev/null 2>&1 || true
fi
exit 0
HOOK
chmod 0755 "${HOOK_DIR}/job-completed.sh"

log "actions/runner v${RUNNER_VERSION}"
tarball="${HOOK_DIR}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz"
if [ ! -f "$tarball" ] || ! echo "${RUNNER_SHA256}  ${tarball}" | sha256sum -c --quiet - 2>/dev/null; then
  fetch_verified "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-x64-${RUNNER_VERSION}.tar.gz" \
    "$RUNNER_SHA256" "$tarball"
fi

host="$(hostname -s)"
for i in $(seq 1 "$COUNT"); do
  dir="${RUNNER_HOME}/actions-runner-${i}"
  name="${host}-zuz-${i}"
  labels="$LABELS"
  [ "$i" -eq 1 ] && labels="${LABELS},${SERIAL_LABEL}"
  log "instance ${i}: ${name} (${labels})"
  if [ ! -f "${dir}/.runner" ]; then
    install -d -o "$RUNNER_USER" -g "$RUNNER_USER" -m 0750 "$dir"
    runuser -u "$RUNNER_USER" -- tar -xzf "$tarball" -C "$dir"
    "${dir}/bin/installdependencies.sh" >/dev/null
    # self-hosted, Linux and X64 are added by the runner itself; labels match case-insensitively.
    (cd "$dir" && runuser -u "$RUNNER_USER" -- ./config.sh --unattended --url "$REPO_URL" --token "$TOKEN" \
      --name "$name" --labels "$labels" --work _work --replace)
  fi
  envfile="${dir}/.env"
  touch "$envfile"
  chown "$RUNNER_USER:$RUNNER_USER" "$envfile"
  grep -q '^ACTIONS_RUNNER_HOOK_JOB_COMPLETED=' "$envfile" ||
    echo "ACTIONS_RUNNER_HOOK_JOB_COMPLETED=${HOOK_DIR}/job-completed.sh" >>"$envfile"
  (
    cd "$dir"
    if [ ! -f .service ]; then ./svc.sh install "$RUNNER_USER" >/dev/null; fi
    ./svc.sh stop >/dev/null 2>&1 || true
    ./svc.sh start >/dev/null
  )
done

log "unattended-upgrades"
cat >/etc/apt/apt.conf.d/20auto-upgrades <<'APT'
APT::Periodic::Update-Package-Lists "1";
APT::Periodic::Unattended-Upgrade "1";
APT::Periodic::AutocleanInterval "7";
APT
systemctl enable --now unattended-upgrades

log "ufw: SSH is the only inbound port"
ufw default deny incoming >/dev/null
ufw default allow outgoing >/dev/null
ufw allow OpenSSH >/dev/null
ufw --force enable >/dev/null

log "nightly docker prune"
cat >/etc/cron.d/zuz-docker-prune <<'CRON'
# T-1203: reclaim disk from images, build cache, stopped containers and volumes no running job uses.
SHELL=/bin/sh
PATH=/usr/sbin:/usr/bin:/sbin:/bin
17 3 * * * root docker system prune -af --volumes >/dev/null 2>&1
CRON
chmod 0644 /etc/cron.d/zuz-docker-prune
systemctl enable --now cron

log "done"
echo "Registered ${COUNT} instance(s) on ${REPO_URL}. Check Settings -> Actions -> Runners, then set the repository variable"
echo "CI_RUNS_ON to [\"self-hosted\",\"linux\",\"x64\",\"zuz\"] (docs/setup/self-hosted-runner.md)."
