#!/usr/bin/env bash
# Self-hosted GitHub Actions runner bootstrap (T-1203). Run as root on a fresh Ubuntu 24.04 x86_64 VM:
#
#   sudo bash setup.sh [instances]                          # asks for the registration token (not echoed)
#   sudo RUNNER_TOKEN=<token> bash setup.sh [instances]     # or reads it from the environment
#
# The token comes from repo Settings -> Actions -> Runners -> New self-hosted runner (valid for one hour; one token registers every
# instance). It is never taken from the command line (argv is world-readable in `ps`) and never written to disk: config.sh gets it
# through its ACTIONS_RUNNER_INPUT_TOKEN environment input. Idempotent: a second run rewrites the files below, undoes settings of an
# older version of this script, and asks for a token only when an instance still needs registering.
#
# What it does: a non-root `runner` user (docker group only, no sudo, no cron); Docker Engine from Docker's apt repository; the host
# tools ci.yml and the moved jobs call (git, curl, jq, zip/unzip, build-essential, psql, gh); the Actions runner at a pinned version
# checked against its published SHA-256; N instances (default 3) as systemd services with labels self-hosted,linux,x64,zuz (instance 1
# also `zuz-serial`, for the ci.yml jobs that use a fixed host port or path), each with its own HOME; job-started and job-completed
# hooks that snapshot and then remove what the job left behind (work dir, HOME, containers, networks, volumes, orphaned processes);
# unattended-upgrades; sshd with password logins off; ufw with SSH as the only inbound port; a nightly `docker system prune`.
# No cloud credential is installed or stored; the only credential on disk is each runner's own registration (.credentials).
# Owner steps and the security model (the docker group is root-equivalent): docs/setup/self-hosted-runner.md.
set -euo pipefail

# --- Pins ---------------------------------------------------------------------------------------------------------------------------
# actions/runner v2.338.0 (latest release, 2026-10-06); the SHA-256 GitHub publishes in the release notes for the linux-x64 tarball.
# The runner updates itself to newer releases once registered; this pin is only what is installed first.
RUNNER_VERSION="2.338.0"
RUNNER_SHA256="af4b794c1bc41d73d40535e3fe092a39f9679cd8d965954c2aca25a05ca41d32"
# Fingerprints of the apt signing keys; a downloaded key that does not match stops the script.
DOCKER_KEY_FPR="9DC858229FC7DD38854AE2D88D81803C0EBFCD88"
GH_KEY_FPR="2C6106201985B60E6C7AC87323F3D4EA75716059"

REPO_URL="${REPO_URL:-https://github.com/bitach-igp/zuzime}"
RUNNER_USER="runner"
RUNNER_HOME="/home/${RUNNER_USER}"
HOOK_DIR="/opt/zuz-runner"
STATE_DIR="/var/lib/zuz-runner"
LABELS="zuz"
SERIAL_LABEL="zuz-serial"

usage() {
  echo "usage: [RUNNER_TOKEN=<token>] $0 [instances (default 3)]   (the token is read from RUNNER_TOKEN or asked for)" >&2
  exit 2
}

[ "$#" -le 1 ] || usage
COUNT="${1:-3}"
[[ "$COUNT" =~ ^[1-9][0-9]?$ ]] || usage
[ "$(id -u)" -eq 0 ] || { echo "run as root (sudo)" >&2; exit 1; }
[ "$(uname -m)" = "x86_64" ] || { echo "x86_64 only" >&2; exit 1; }
# shellcheck source=/dev/null
. /etc/os-release
[ "${ID:-}" = "ubuntu" ] && [ "${VERSION_ID:-}" = "24.04" ] || { echo "Ubuntu 24.04 only" >&2; exit 1; }

export DEBIAN_FRONTEND=noninteractive
log() { printf '\n== %s\n' "$*"; }

# The registration token, asked for once and only if an instance needs it.
TOKEN="${RUNNER_TOKEN:-}"
unset RUNNER_TOKEN
need_token() {
  [ -n "$TOKEN" ] && return 0
  if [ -t 0 ]; then
    read -rs -p "Runner registration token: " TOKEN
    echo
  else
    read -r TOKEN || true
  fi
  [ -n "$TOKEN" ] || { echo "no registration token (set RUNNER_TOKEN or type it when asked)" >&2; exit 1; }
}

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

log "sshd: keys only"
# Refuse to turn passwords off on a machine nobody can reach with a key.
if ! find /root/.ssh /home/*/.ssh -maxdepth 1 -name authorized_keys -size +0 2>/dev/null | grep -q .; then
  echo "no authorized_keys found for any user: add your SSH key before running this (it disables password logins)" >&2
  exit 1
fi
install -d -m 0755 /etc/ssh/sshd_config.d
# 00- sorts before cloud-init's 50-cloud-init.conf; sshd keeps the first value it reads.
cat >/etc/ssh/sshd_config.d/00-zuz-runner.conf <<'SSHD'
# T-1203: SSH keys only.
PasswordAuthentication no
KbdInteractiveAuthentication no
PermitRootLogin prohibit-password
SSHD
chmod 0644 /etc/ssh/sshd_config.d/00-zuz-runner.conf
sshd -t
systemctl reload ssh 2>/dev/null || systemctl restart ssh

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
systemctl enable docker
systemctl restart docker

log "user ${RUNNER_USER} (docker group only, no sudo, no cron)"
if ! id "$RUNNER_USER" >/dev/null 2>&1; then
  useradd --create-home --home-dir "$RUNNER_HOME" --shell /bin/bash "$RUNNER_USER"
fi
usermod --groups docker "$RUNNER_USER"
passwd --lock "$RUNNER_USER" >/dev/null
rm -f "/etc/sudoers.d/${RUNNER_USER}"
touch /etc/cron.deny
grep -qx "$RUNNER_USER" /etc/cron.deny || echo "$RUNNER_USER" >>/etc/cron.deny
crontab -r -u "$RUNNER_USER" 2>/dev/null || true
# An earlier version of this script made /usr/local/bin writable by the runner group and installed the AWS CLI; ci.yml now
# installs its tools under $RUNNER_TEMP and no self-hosted job calls `aws`, so undo both.
chown root:root /usr/local/bin
chmod 0755 /usr/local/bin
rm -rf /usr/local/aws-cli /usr/local/bin/aws /usr/local/bin/aws_completer

log "job hooks"
install -d -m 0755 "$HOOK_DIR"
install -d -m 0755 "$STATE_DIR"
cat >"${HOOK_DIR}/job-started.sh" <<'HOOK'
#!/usr/bin/env bash
# ACTIONS_RUNNER_HOOK_JOB_STARTED (T-1203): note the containers, networks and volumes that exist before this job, so the
# job-completed hook removes only what appeared during the job (other instances' running jobs are left alone).
set -uo pipefail
n="${ZUZ_RUNNER_INSTANCE:?}"
state="/var/lib/zuz-runner/${n}"
docker ps -aq --no-trunc >"${state}/containers" 2>/dev/null || :
docker network ls -q --no-trunc >"${state}/networks" 2>/dev/null || :
docker volume ls -q >"${state}/volumes" 2>/dev/null || :
exit 0
HOOK
cat >"${HOOK_DIR}/job-completed.sh" <<'HOOK'
#!/usr/bin/env bash
# ACTIONS_RUNNER_HOOK_JOB_COMPLETED (T-1203): after every job, remove what the job left behind so the next job starts clean:
# containers (running or not, whatever their restart policy) that mount this instance's work dir or appeared during the job,
# networks and volumes that appeared during the job, processes the job orphaned, the instance's HOME and work dir, and anything
# written into the shared /home/runner. A container that appeared during the job but belongs to another instance's running job
# (it mounts that instance's work dir, or sits on a runner-made github_network_*) is left alone. This is hygiene against leftovers
# and casual implants, not a security boundary: the docker group is root-equivalent (docs/setup/self-hosted-runner.md).
set -uo pipefail
n="${ZUZ_RUNNER_INSTANCE:?}"
base="/home/runner"
work="${base}/actions-runner-${n}/_work"
home="${base}/home-${n}"
state="/var/lib/zuz-runner/${n}"
have_snapshot=0
[ -s "${state}/containers" ] && have_snapshot=1

# Containers.
for id in $(docker ps -aq --no-trunc 2>/dev/null); do
  info="|$(docker inspect --format '{{range .Mounts}}{{.Source}}|{{end}}{{range $k, $v := .NetworkSettings.Networks}}net:{{$k}}|{{end}}' "$id" 2>/dev/null)" || continue
  remove=0
  case "$info" in *"|${work}/"* | *"|${work}|"*) remove=1 ;; esac
  if [ "$remove" -eq 0 ] && [ "$have_snapshot" -eq 1 ] && ! grep -qx "$id" "${state}/containers"; then
    remove=1
    grep -Eq "\|${base}/actions-runner-[0-9]+/_work" <<<"$info" && remove=0
    grep -q '|net:github_network_' <<<"$info" && remove=0
  fi
  [ "$remove" -eq 1 ] && docker rm -f -v "$id" >/dev/null 2>&1
done
# Networks and volumes created during the job (one still in use by another job refuses removal, which is ignored).
if [ "$have_snapshot" -eq 1 ]; then
  for id in $(docker network ls -q --no-trunc 2>/dev/null); do
    grep -qx "$id" "${state}/networks" && continue
    name="$(docker network inspect --format '{{.Name}}' "$id" 2>/dev/null)" || continue
    case "$name" in github_network_*) continue ;; esac
    docker network rm "$id" >/dev/null 2>&1
  done
  for v in $(docker volume ls -q 2>/dev/null); do
    grep -qx "$v" "${state}/volumes" || docker volume rm "$v" >/dev/null 2>&1
  done
fi
rm -f "${state}/containers" "${state}/networks" "${state}/volumes"

# Processes in this instance's service cgroup that are not under the runner's own process tree (daemons the job detached).
unit="${ZUZ_RUNNER_UNIT:-}"
main=0
[ -n "$unit" ] && main="$(systemctl show -p MainPID --value "$unit" 2>/dev/null || echo 0)"
cg="$(awk -F: '$1 == "0" { print $3 }' /proc/self/cgroup)"
if [ "${main:-0}" -gt 1 ] && [ -n "$cg" ] && [ -r "/sys/fs/cgroup${cg}/cgroup.procs" ]; then
  keep=" ${main} "
  frontier="$main"
  while [ -n "$frontier" ]; do
    next=""
    for p in $frontier; do
      for c in $(ps -o pid= --ppid "$p" 2>/dev/null); do
        keep="${keep}${c} "
        next="${next} ${c}"
      done
    done
    frontier="$next"
  done
  while read -r pid; do
    case "$keep" in *" ${pid} "*) ;; *) kill -9 "$pid" 2>/dev/null ;; esac
  done <"/sys/fs/cgroup${cg}/cgroup.procs"
fi

# Files: the work dir (except _temp, which the runner still uses), the instance's HOME, and the shared home's dotfiles and caches.
wipe() { find "$1" -mindepth 1 -maxdepth 1 "${@:2}" -exec rm -rf {} + 2>/dev/null; }
wipe "$work" ! -name _temp
wipe "$work/_temp"
wipe "$home"
wipe "$base" ! -name 'actions-runner-*' ! -name 'home-*'
# Files a container wrote as root are not the runner user's to delete; remove them through Docker.
if [ -n "$(find "$work" "$home" -mindepth 1 ! -path "$work/_temp" -print -quit 2>/dev/null)" ]; then
  docker run --rm -v "${work}:/w" -v "${home}:/h" alpine:3.22 sh -c \
    'find /w -mindepth 1 -maxdepth 1 ! -name _temp -exec rm -rf {} +; find /w/_temp /h -mindepth 1 -maxdepth 1 -exec rm -rf {} +' \
    >/dev/null 2>&1
fi
exit 0
HOOK
chmod 0755 "${HOOK_DIR}/job-started.sh" "${HOOK_DIR}/job-completed.sh"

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
  install -d -o "$RUNNER_USER" -g "$RUNNER_USER" -m 0700 "${RUNNER_HOME}/home-${i}"
  install -d -o "$RUNNER_USER" -g "$RUNNER_USER" -m 0700 "${STATE_DIR}/${i}"
  if [ ! -f "${dir}/.runner" ]; then
    need_token
    install -d -o "$RUNNER_USER" -g "$RUNNER_USER" -m 0750 "$dir"
    runuser -u "$RUNNER_USER" -- tar -xzf "$tarball" -C "$dir"
    "${dir}/bin/installdependencies.sh" >/dev/null
    # self-hosted, Linux and X64 are added by the runner itself; labels match case-insensitively. The token travels in the
    # environment (config.sh reads ACTIONS_RUNNER_INPUT_<OPTION>), not in argv.
    (cd "$dir" && ACTIONS_RUNNER_INPUT_TOKEN="$TOKEN" runuser -u "$RUNNER_USER" -- ./config.sh --unattended --url "$REPO_URL" \
      --name "$name" --labels "$labels" --work _work --replace)
  fi
  # An earlier version of this script set the hook in .env; the hooks now live in the root-owned unit drop-in.
  if [ -f "${dir}/.env" ]; then sed -i '/^ACTIONS_RUNNER_HOOK_JOB_\(STARTED\|COMPLETED\)=/d' "${dir}/.env"; fi
  (cd "$dir" && { [ -f .service ] || ./svc.sh install "$RUNNER_USER" >/dev/null; })
  unit="$(cat "${dir}/.service")"
  install -d -m 0755 "/etc/systemd/system/${unit}.d"
  cat >"/etc/systemd/system/${unit}.d/zuz.conf" <<UNIT
[Service]
Environment=HOME=${RUNNER_HOME}/home-${i}
Environment=ZUZ_RUNNER_INSTANCE=${i}
Environment=ZUZ_RUNNER_UNIT=${unit}
Environment=ACTIONS_RUNNER_HOOK_JOB_STARTED=${HOOK_DIR}/job-started.sh
Environment=ACTIONS_RUNNER_HOOK_JOB_COMPLETED=${HOOK_DIR}/job-completed.sh
UNIT
  systemctl daemon-reload
  systemctl restart "$unit"
done
TOKEN=""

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
