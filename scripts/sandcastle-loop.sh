#!/usr/bin/env bash
# Start the shared Sandcastle loop in the background for one repository.
# Configuration comes from the environment. See scripts/sandcastle-loop/README.md.
#   LOOP_REPO     owner/name (default: the git repo in the current directory)
#   LOOP_LOG_DIR  log directory (default: /workspace/loops/<repo name>)
#   LOOP_STATE_DIR  pid, lock and status files (default: /workspace/<repo name>-state; never /tmp)
#   LOOP_ENV_FILE   dotenv file with the project PAT as GH_TOKEN (default: .sandcastle/.env)
#   LOOP_WEBHOOK_FILE  file with LOOP_WEBHOOK_URL and LOOP_WEBHOOK_KEY (default: <state dir>/webhook.env, outside .sandcastle/.env)
#   LOOP_IMAGE    sandbox image name (the script checks that it exists)
# Run the script from a checkout of the target repository.
#   REDACT_ENV_FILE  dotenv file whose values the loop masks in its output (default: .sandcastle/.env)
#   LOOP_STORAGE_CONF podman storage config for this repo (exported as CONTAINERS_STORAGE_CONF)
#   LOOP_DOCTOR      preflight doctor command (default: sandcastle-loop/doctor.sh; empty: no doctor)
#   LOOP_INSTALL_HOOKS  git hook install command (default: scripts/install-hooks.sh of the checkout, if it has one; empty: no install)
# The loop output goes through a redaction filter. Log files get mode 600.
set -euo pipefail
umask 077

# The GH_TOKEN of the box can be invalid. Remove it, then load the project PAT from the env file.
# The file is read as text (never sourced). Only the line GH_TOKEN=<value> is used.
unset GH_TOKEN GITHUB_TOKEN
ENV_FILE="${LOOP_ENV_FILE:-.sandcastle/.env}"
if [ -f "$ENV_FILE" ]; then
  PAT_LINE="$(grep -E '^GH_TOKEN=' "$ENV_FILE" | tail -n 1 || true)"
  PAT_VALUE="${PAT_LINE#GH_TOKEN=}"
  PAT_VALUE="${PAT_VALUE%\"}"; PAT_VALUE="${PAT_VALUE#\"}"
  PAT_VALUE="${PAT_VALUE%\'}"; PAT_VALUE="${PAT_VALUE#\'}"
  if [ -n "$PAT_VALUE" ]; then export GH_TOKEN="$PAT_VALUE"; fi
  unset PAT_LINE PAT_VALUE
fi
if [ -z "${GH_TOKEN:-}" ]; then
  echo "Warning: no GH_TOKEN (project PAT) in $ENV_FILE. gh uses its own login." >&2
fi

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

if [ -z "${LOOP_REPO:-}" ]; then
  LOOP_REPO="$(gh repo view --json nameWithOwner --jq .nameWithOwner)"
fi
export LOOP_REPO
REPO_NAME="${LOOP_REPO##*/}"
LOG_DIR="${LOOP_LOG_DIR:-/workspace/loops/$REPO_NAME}"
export LOOP_LOG_DIR="$LOG_DIR"
mkdir -p "$LOG_DIR"
chmod 700 "$LOG_DIR"
STATE_DIR="${LOOP_STATE_DIR:-/workspace/$REPO_NAME-state}"
export LOOP_STATE_DIR="$STATE_DIR"
mkdir -p "$STATE_DIR"
chmod 700 "$STATE_DIR"
CHECK_SECRETS="$SCRIPT_DIR/sandcastle-loop/check-no-secrets.sh"

LOCK_FILE="$STATE_DIR/loop.lock"
PID_FILE="$STATE_DIR/loop.pid"
STATUS_FILE="$STATE_DIR/loop.status.json"
export LOOP_WEBHOOK_FILE="${LOOP_WEBHOOK_FILE:-$STATE_DIR/webhook.env}"

exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "The loop for $LOOP_REPO is already running (lock: $LOCK_FILE)." >&2
  exit 1
fi
if [ -f "$PID_FILE" ] && kill -0 "$(cat "$PID_FILE")" 2>/dev/null; then
  echo "The loop for $LOOP_REPO is already running (pid $(cat "$PID_FILE"))." >&2
  exit 1
fi

export XDG_RUNTIME_DIR=/tmp/xdg-runtime-loop
mkdir -p "$XDG_RUNTIME_DIR"
chmod 700 "$XDG_RUNTIME_DIR"

if [ -n "${LOOP_STORAGE_CONF:-}" ]; then export CONTAINERS_STORAGE_CONF="$LOOP_STORAGE_CONF"; fi

if [ -n "${LOOP_IMAGE:-}" ] && ! podman image exists "$LOOP_IMAGE"; then
  echo "The image $LOOP_IMAGE does not exist. Build it first." >&2
  exit 1
fi

# Install the git hooks on the common config of the clone, so each worktree of a loop agent has them.
if [ -z "${LOOP_INSTALL_HOOKS+set}" ]; then
  LOOP_INSTALL_HOOKS=""
  if [ -f scripts/install-hooks.sh ]; then LOOP_INSTALL_HOOKS="bash scripts/install-hooks.sh"; fi
fi
if [ -n "$LOOP_INSTALL_HOOKS" ] && ! bash -c "$LOOP_INSTALL_HOOKS"; then
  echo "The hook install failed. The loop does not start." >&2
  exit 1
fi

# Preflight doctor: no loop and no agent start when a check fails.
DOCTOR="${LOOP_DOCTOR-$SCRIPT_DIR/sandcastle-loop/doctor.sh}"
if [ -n "$DOCTOR" ]; then
  if ! bash -c "$DOCTOR"; then
    echo "The doctor failed. The loop does not start." >&2
    exit 1
  fi
fi
export LOOP_DOCTOR_DONE=1

if ! "$CHECK_SECRETS" "$LOG_DIR"; then
  echo "A log in $LOG_DIR contains a token. Remove the token and start again." >&2
  exit 1
fi

NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
printf '{\n  "repo": "%s",\n  "state": "starting",\n  "started_at": "%s",\n  "updated_at": "%s",\n  "last_progress_at": "%s"\n}\n' \
  "$LOOP_REPO" "$NOW" "$NOW" "$NOW" >"$STATUS_FILE"

LOG_FILE="$LOG_DIR/$(date +%Y%m%d-%H%M).log"
: >"$LOG_FILE"
ln -sfn "$LOG_FILE" "$LOG_DIR/current.log"

# The child must not keep the lock open (fd 9), so the next start can take it after the loop ends.
# The subshell runs the loop through the redaction filter, then checks the logs again.
setsid nohup bash -c '
  npx tsx "$1/sandcastle-loop/main.mts" 2>&1 \
    | npx tsx "$1/sandcastle-loop/redact-filter.mts" >>"$2"
  "$1/sandcastle-loop/check-no-secrets.sh" "$3" >>"$2" 2>&1 || true
' _ "$SCRIPT_DIR" "$LOG_FILE" "$LOG_DIR" >/dev/null 2>&1 9>&- &
echo $! >"$PID_FILE"
echo "Started the loop for $LOOP_REPO (pid $!). Log: $LOG_DIR/current.log"
