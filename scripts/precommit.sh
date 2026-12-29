#!/usr/bin/env bash
# Pre-commit checks, in order: format, lint, typecheck, ledger fixtures, diagnostic size, tests, coverage, CRAP.
# It stops at the first failure and names it. Run it before each commit: bash scripts/precommit.sh
# The repository has no formatter or linter package (Node 22 does the job), so:
#   format = no whitespace errors in the diff (git diff --check) and no CR line end in the tracked shell scripts
#   lint   = bash -n on every shell script, and the privacy check (no personal data)
set -u
cd "$(git rev-parse --show-toplevel)" || exit 1

step() {
  local name="$1"; shift
  echo "precommit: $name"
  if ! "$@"; then
    echo "precommit: FAILED at step \"$name\"" >&2
    exit 1
  fi
}

format() {
  git diff --check HEAD -- . && ! git ls-files -z '*.sh' | xargs -0 grep -l -P '\r$' 2>/dev/null
}

lint() {
  local file
  while IFS= read -r file; do
    bash -n "$file" || return 1
  done < <(git ls-files '*.sh' 'scripts/hooks/*')
  npm run --silent privacy
}

step format format
step lint lint
step typecheck npm run typecheck
step ledger-fixtures npm run --silent check:ledger-fixtures
step diagnostic-size npm test --silent --workspace @automations/dev-checks -- src/diagnostic-size.test.ts
step tests npm test --silent
step coverage npm run coverage --workspaces --if-present --silent
step crap npm run crap
echo "precommit: all steps passed"
