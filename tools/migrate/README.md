# migrate

`apply.sh` applies the files of `supabase/migrations/*.sql` in name order with `psql -v ON_ERROR_STOP=1`.

- It reads the connection string from `SUPABASE_DB_URL`. If the variable is empty, it prints a message and exits 0. It never prints the connection string.
- It creates `public.schema_migrations (name text primary key, applied_at timestamptz default now())` if needed. The role `automations_watcher` has no access to this table.
- Each file and its record run in one transaction. A file that is already recorded is skipped.

- A skip list keeps chosen files out of a run. Set `MIGRATE_SKIP` or the flag `--skip <names>` (also `--skip=<names>`). Use file names, separated by commas. Spaces around a name are ignored. The script does not apply or record a listed file, and prints `skipped: <file>`. A name that matches no file gives a `warning:` line, and the run continues. An empty list changes nothing.

## Run

    SUPABASE_DB_URL=<connection string> tools/migrate/apply.sh [--skip <names>] [migrations-dir]
    SUPABASE_DB_URL=<connection string> MIGRATE_SKIP=0019_payments_projection.sql tools/migrate/apply.sh

In the `Migrate` workflow (`workflow_dispatch`), the input `skip` sets `MIGRATE_SKIP`.

## Test

Set `TEST_DATABASE_URL` to a superuser connection string of an empty test database, then run `npm test`. The test runs the script twice and checks that the second run applies nothing. Without `TEST_DATABASE_URL`, the database tests are skipped.

The shell test `bash tools/migrate/apply.test.sh` needs no database. It puts a fake `psql` on PATH and uses fixture files in a temp folder. It checks an empty skip list, a skip list with one file, an unknown name, spaces, and the flag. `npm test` and `scripts/ci-local.sh` run it.
