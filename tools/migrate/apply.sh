#!/usr/bin/env bash
# Apply the SQL files of supabase/migrations in name order.
# Usage: tools/migrate/apply.sh [--skip <names>] [migrations-dir]
# The connection string comes from SUPABASE_DB_URL. The script never prints it.
# Skip list: file names, separated by commas, from MIGRATE_SKIP and from --skip (also --skip=<names>).
# A file in the list is not applied and not recorded. The script prints "skipped: <file>" for it.
# A name that matches no file gives a warning.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
dir=""
skip_list="${MIGRATE_SKIP:-}"
while [ $# -gt 0 ]; do
  case "$1" in
    --skip) skip_list+=",${2:-}"; shift $(($# > 1 ? 2 : 1)) ;;
    --skip=*) skip_list+=",${1#--skip=}"; shift ;;
    *) dir="$1"; shift ;;
  esac
done
dir="${dir:-$root/supabase/migrations}"

if [ -z "${SUPABASE_DB_URL:-}" ]; then
  echo "SUPABASE_DB_URL is empty. Skip the migrations."
  exit 0
fi

# Trim the spaces around each name of the skip list. Ignore empty names. Warn in list order.
declare -A skip_names=()
IFS=',' read -r -a raw_names <<<"$skip_list"
for raw in "${raw_names[@]}"; do
  name="${raw#"${raw%%[![:space:]]*}"}"
  name="${name%"${name##*[![:space:]]}"}"
  [ -z "$name" ] || [ -n "${skip_names[$name]+set}" ] && continue
  skip_names["$name"]=1
  [[ "$name" == *.sql && -e "$dir/$name" ]] || echo "warning: MIGRATE_SKIP name matches no file: $name"
done

run() {
  psql -X -q -A -t -v ON_ERROR_STOP=1 -d "$SUPABASE_DB_URL" "$@"
}

run -c "
create table if not exists public.schema_migrations (
  name text primary key,
  applied_at timestamptz default now()
);
alter table public.schema_migrations enable row level security;
revoke all on public.schema_migrations from public;
do \$\$
begin
  if exists (select 1 from pg_roles where rolname = 'automations_watcher') then
    revoke all on public.schema_migrations from automations_watcher;
  end if;
end
\$\$;"

applied=0
skipped=0
shopt -s nullglob
for file in "$dir"/*.sql; do
  name="$(basename "$file")"
  if [ -n "${skip_names[$name]+set}" ]; then
    echo "skipped: $name"
    continue
  fi
  escaped="${name//\'/\'\'}"
  done_count="$(run -c "select count(*) from public.schema_migrations where name = '$escaped'")"
  if [ "$done_count" != "0" ]; then
    echo "skip $name"
    skipped=$((skipped + 1))
    continue
  fi
  echo "apply $name"
  run --single-transaction -f "$file" -c "insert into public.schema_migrations (name) values ('$escaped')"
  applied=$((applied + 1))
done

echo "done: applied $applied, skipped $skipped"
