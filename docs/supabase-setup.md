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

## 3. Make the role key

1. Copy the JWT secret of the project (Project settings, API).
2. On your own computer, set `SUPABASE_JWT_SECRET` in the environment and run `admin make-watcher-key`. It signs a JWT for the role `automations_watcher` with the JWT secret and prints it one time.
3. Enter the result in Kody as `SUPABASE_KEY` (step 5). Do not give it to an agent.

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
| `SUPABASE_KEY` | The key from step 3. |

For each Account, also enter the secrets that the Account names, for example `CHILD1_LIBRUS_LOGIN` and `CHILD1_LIBRUS_PASSWORD`. The database holds only the names.

## 6. Data is kept forever

No job deletes rows. Delivered Outbox entries stay too. Migration `0010_outbox_keep.sql` removes the old purge policy and the `delete` grant on `outbox`, so the role `automations_watcher` cannot delete any row.

## Tests

CI applies the migration to a Postgres service container and tests the RLS policies. See `tools/sql-tests/README.md`. The test in `tools/migrate` runs `apply.sh` twice and checks that the second run does nothing.
