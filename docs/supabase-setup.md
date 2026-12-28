# Supabase setup

Follow these steps one time for each deployment.

## 1. Create the project

1. Sign in to Supabase and create a new project.
2. Select the region Frankfurt (`eu-central-1`).
3. Save the database password in your password manager. Do not put it in the repository.

## 2. Apply the migrations

GitHub Actions applies the files in `supabase/migrations` when they change on `main`. The workflow `migrate.yml` runs after the CI checks pass. It records each applied file in `public.schema_migrations` and skips the files that are already applied.

1. Open Project settings, Database. Copy the session pooler URI.
2. Set the Actions secret. Run `gh secret set SUPABASE_DB_URL -R <owner>/<repo>`. Paste the value at the prompt.
3. Run the workflow `migrate` with `workflow_dispatch`, or merge a change to `supabase/migrations`.

If the secret is empty, the workflow prints a message and does nothing. Do not put the `service_role` key or the JWT secret in Actions.

To apply the files from your own computer, set `SUPABASE_DB_URL` in the environment and run `tools/migrate/apply.sh`. See `tools/migrate/README.md`.

Fallback: open the SQL editor of the project, paste the content of `supabase/migrations/0001_init.sql` and run it. The file is idempotent.

The migrations 0007 to 0009 add the event journal (ADR 0006):

- `0007_journal_events.sql` makes the table `journal_events`, a trigger that rejects `update`, `delete` and `truncate`, and the view `journal_heads` (the last event of each stream).
- `0008_journal_backfill.sql` copies each `item_details` row into `journal_events` as one event. `item_details` stays.
- `0009_journal_backfill_again.sql` runs the copy a second time, for the rows that the old code wrote between 0008 and the deploy.

Each of them can run more than once. A second run of the copy adds no row.

Migration `0011_journal_payment_kind.sql` replaces the check constraint on `journal_events.kind`, so the kind `payment` is allowed. It changes no row.

Migration `0020_journal_ledger_kind.sql` does the same for the kind `ledger` (organizer ledgers that `activities-watch` saves). It keeps all older kinds, changes no row, and can run more than once.

The migrations make the tables, the RLS policies and the role `automations_watcher`. The role can:

- read the config tables (`families`, `children`, `accounts`, `activities`, `recipients`);
- read and insert `items`;
- read and insert `outbox` entries, update only `outbox.delivered_at`, and delete `outbox` entries that were delivered more than 30 days ago;
- read and insert `journal_events`, and read `journal_heads`. The role cannot update or delete a Journal event, and no role can (a trigger rejects it);
- read, insert, and update `kradziejka_bots` (the registry of the suspended kradziejka package; the package was removed from the code in #254, the table and migration `0003` stay because migrations are append-only). The role cannot delete those rows. Webhook keys in that table are ciphertext.

## 3. Make the Supabase secret key for Kody

The watchers do not use a self-signed JWT. A hosted Supabase project signs its JWTs with ES256, so Supabase rejects a watcher JWT that `admin make-watcher-key` signs with HS256. The watchers use a dedicated Supabase secret key (`sb_secret_...`).

1. In the Supabase dashboard, open the API keys of the project and create a new secret key. Give it its own name (for example `kody`), so that you can revoke it alone.
2. Enter it in Kody as the Key `SUPABASE_KEY` (step 5). Do not give it to an agent.

Rules for a secret key (Supabase documentation):

- Send it only in the `apikey` header. Never send it in `Authorization: Bearer`: Supabase then fails the JWT check.
- With the `apikey` header only, it works for `/rest/v1/*` (PostgREST) and for `/storage/v1/*` (Storage).
- It is a key with elevated access. The RLS limits of the role `automations_watcher` do not limit it. Keep it in Kody only, and revoke it in the dashboard if it leaks.

The package code does not set the header. The Kody Key `SUPABASE_KEY` (provider `supabase`) injects `apikey: {value}`, and the code sends neither `apikey` nor `Authorization` (see `docs/kody-deploy.md`).

The `service_role` key stays on your computer. Only the admin CLI uses it. Never enter it in Kody.

## 4. Fill the config with the admin CLI

On your own computer, set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` in the environment. Then run the commands in this order. See `tools/admin/README.md` for all options.

1. `admin add-family --name "Example Family"`
2. `admin add-child --family <family-id> --name "Child One" --has-librus`
3. `admin add-account --family <family-id> --child <child-id> --service librus --login-secret CHILD1_LIBRUS_LOGIN --password-secret CHILD1_LIBRUS_PASSWORD`
4. `admin add-recipient --family <family-id> --chat-id 1000001 --language en --children <child-id>`

The CLI takes secret NAMES only. `add-account` prints the Kody secrets that you must enter in step 5. To load a seed file, run `admin import-seed <file>`. Use `admin list` to see the config and `admin disable-account --id <account-id>` to stop an Account.

## 5. Enter the Kody secrets

Enter these secrets in Kody and approve them for the host:

| Secret | Value |
| --- | --- |
| `SUPABASE_URL` | The project URL (`https://<project-ref>.supabase.co`). |
| `SUPABASE_KEY` | The Supabase secret key (`sb_secret_...`) from step 3. It is a Kody Key (provider `supabase`) that injects the header `apikey: {value}` on the Supabase project host. |

For each Account, also enter the secrets that the Account names, for example `CHILD1_LIBRUS_LOGIN` and `CHILD1_LIBRUS_PASSWORD`. The database holds only the names.

## 6. Data is kept forever

No job deletes rows. Delivered Outbox entries stay too. Migration `0010_outbox_keep.sql` removes the old purge policy and the `delete` grant on `outbox`, so the role `automations_watcher` cannot delete any row.

## Tests

CI applies the migration to a Postgres service container and tests the RLS policies. See `tools/sql-tests/README.md`. The test in `tools/migrate` runs `apply.sh` twice and checks that the second run does nothing.
