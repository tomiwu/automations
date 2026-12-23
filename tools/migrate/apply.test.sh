#!/usr/bin/env bash
# Shell test of apply.sh with a fake psql on PATH and a temp folder of fixture migration files.
# It needs no database and no network. Usage: bash tools/migrate/apply.test.sh
set -uo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
script="$root/tools/migrate/apply.sh"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT

mkdir -p "$work/bin" "$work/migrations"
# The fake psql records the file of each "-f" call. It answers "0" to the count query.
cat > "$work/bin/psql" <<'FAKE'
#!/usr/bin/env bash
while [ $# -gt 0 ]; do
  case "$1" in
    -f) printf '%s\n' "$(basename "$2")" >> "$FAKE_PSQL_LOG"; shift 2 ;;
    -c) case "$2" in "select count(*)"*) echo 0 ;; esac; shift 2 ;;
    *) shift ;;
  esac
done
FAKE
chmod +x "$work/bin/psql"
for name in 0018_a.sql 0019_payments_projection.sql 0020_b.sql 0021_c.sql; do
  echo "select 1;" > "$work/migrations/$name"
done

failures=0
check() { # check <description> <condition-exit-code>
  if [ "$2" -eq 0 ]; then echo "ok: $1"; else echo "FAIL: $1"; failures=$((failures + 1)); fi
}

# run_apply <skip-env> [extra apply.sh arguments]: sets OUTPUT and APPLIED (the files that psql applied, in order).
run_apply() {
  local skip="$1"; shift
  : > "$work/applied.log"
  OUTPUT="$(PATH="$work/bin:$PATH" FAKE_PSQL_LOG="$work/applied.log" SUPABASE_DB_URL="postgresql://fake" \
    MIGRATE_SKIP="$skip" bash "$script" "$work/migrations" "$@" 2>&1)"
  APPLIED="$(paste -sd ' ' "$work/applied.log")"
}

echo "case 1: empty MIGRATE_SKIP applies all files in order"
run_apply ""
[ "$APPLIED" = "0018_a.sql 0019_payments_projection.sql 0020_b.sql 0021_c.sql" ]; check "all four files applied in order" $?
! grep -q "^skipped:" <<<"$OUTPUT"; check "no skipped line" $?
! grep -qi "warning" <<<"$OUTPUT"; check "no warning" $?

echo "case 2: MIGRATE_SKIP with 0019 applies all files except 0019"
run_apply "0019_payments_projection.sql"
[ "$APPLIED" = "0018_a.sql 0020_b.sql 0021_c.sql" ]; check "0019 is not applied" $?
grep -qx "skipped: 0019_payments_projection.sql" <<<"$OUTPUT"; check "prints skipped: 0019_payments_projection.sql" $?
[ "$(grep -c "^skipped:" <<<"$OUTPUT")" = 1 ]; check "one skipped line" $?
grep -qx "done: applied 3, skipped 0" <<<"$OUTPUT"; check "the summary counts three applied" $?

echo "case 3: an unknown name prints a warning and the run continues"
run_apply "0099_missing.sql"
[ "$APPLIED" = "0018_a.sql 0019_payments_projection.sql 0020_b.sql 0021_c.sql" ]; check "all files applied" $?
grep -qx "warning: MIGRATE_SKIP name matches no file: 0099_missing.sql" <<<"$OUTPUT"; check "prints the warning" $?
run_apply "0099_b.sql,0098_a.sql,0099_b.sql"
[ "$(grep "^warning:" <<<"$OUTPUT" | sed 's/.*: //' | paste -sd ' ')" = "0099_b.sql 0098_a.sql" ]
check "one warning for each unknown name, in list order" $?

echo "case 4: spaces around names are trimmed, several names, and the --skip flag"
run_apply " 0019_payments_projection.sql , 0021_c.sql ,"
[ "$APPLIED" = "0018_a.sql 0020_b.sql" ]; check "two files skipped" $?
grep -qx "skipped: 0021_c.sql" <<<"$OUTPUT"; check "prints skipped: 0021_c.sql" $?
run_apply "" --skip "0020_b.sql"
[ "$APPLIED" = "0018_a.sql 0019_payments_projection.sql 0021_c.sql" ]; check "the --skip flag skips 0020" $?
run_apply "" --skip=0020_b.sql
[ "$APPLIED" = "0018_a.sql 0019_payments_projection.sql 0021_c.sql" ]; check "the --skip=<list> flag skips 0020" $?

echo "secrets: the output has no connection string"
! grep -q "postgresql://" <<<"$OUTPUT"; check "no connection string in the output" $?

if [ "$failures" -ne 0 ]; then echo "apply.test.sh: $failures check(s) failed"; exit 1; fi
echo "apply.test.sh: all checks passed"
