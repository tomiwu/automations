# Agent notes: @tomiwu/activities-watch

Watches the apps of the after-school Activities (ActiveNow, Edusky, Mondo) for one Family and sends cancelled and moved classes to the Recipients on Telegram. The config lives in Supabase.

## Imports

```ts
import sessions from "kody:@tomiwu/activities-watch/sessions";
import afterSchool from "kody:@tomiwu/activities-watch/after-school";
```

| Export | Input | Output | Side effects |
| --- | --- | --- | --- |
| `./sessions` | none | `{ sessions, errors }`, every Session of the next 14 days, ordered by start | logs in to the apps, read-only |
| `./stored-sessions` | `{ childId?, from?, to? }` | `{ timezone, from, to, accounts, sessions }`. Each Session has `childId` (the Journal `child_id`), `vanished`, `seq`, `lastChanged`. Each Account has `childId` and `lastSavedAt` | none (reads Supabase only, 3 fetches at most) |
| `./after-school` | `{ childId, day: "YYYY-MM-DD", language?: "pl" \| "en" }` | `{ text }` | read-only |
| `./activenow-ledger` | `{ monthsBack?: 1..6 }` (default 3; other keys are errors) | `{ today, from, accounts, fetches }`. Each Account has `accountId`, `childId`, `child`, `group`, `banner`, `transfer` (with `payuOnly`), `entries` (`{ date, title, amount, kind, upcoming }`, only `date >= from`), `olderEntries`, `error` and `outcome` (`ok`, `login_redirect`, `block`, `error`) | logs in to ActiveNow, read-only, writes nothing (no event, no cache). It ignores the 20 hour rule. A block page or a login redirect stops the later Accounts. For diagnostics: do not call it on a day when the scheduled run read the ledger already, if you can avoid it |
| `./edusky-billing-shape` | none | `{ accounts, fetches? }`: shapes of the Edusky agreement and balance answers per Account (no values) | logs in to Edusky, read-only, 6 requests at most per Account |
| `./mondo-billing-shape` | none | `{ accounts, fetches? }`: masked navigation, up to 3 billing-page skeletons per Account (no values) | logs in to Mondo, read-only, 5 requests at most per Account |
| `./ledger-diagnostics` | none | `{ records }`: last 10 shape records of unknown Edusky agreement rows (key names and value classes only, with `nested` classes of object fields, with time and `accountId`), newest first | reads package storage only, no fetch (#367) |
| `./scheduled` | none | `{ ok: true }`, or `{ ok: false, partialFailures: [{ part, service, outcome }] }` when an Account or a ledger failed (no throw, data stays saved) | runs the Watchers, writes Items and the Outbox, sends Telegram messages |

`./scheduled` is the job in `package.json` (`kody.jobs`). Do not call it as a test: it can send real messages.

## Journal

`./scheduled` appends Session events to the append-only table `journal_events` (ADR 0006), once at the end of the run, from the Sessions that it read already. The calendar sync must use `./stored-sessions`. It must not use `./sessions`: that export logs in to the apps and stays for manual use. `from` defaults to today, `to` to `from` + 13 (at most 60 days). Check `lastSavedAt` of each Account for stale data. Nothing changes or deletes a Journal event.

## Ledger

After the Sessions step, `./scheduled` reads the ledger of each enabled ActiveNow, Edusky and Mondo Account and appends it to the Journal (stream `ledger:<account id>`, kind `ledger`, events `LedgerObserved` and `LedgerChanged`). Each attempt also appends one `LedgerChecked` event to `check:activities-watch:ledger:<account id>` with `outcome` (`ok`, `login_redirect`, `block`, `error`), `readAt` and `entries`. A failed read appends only the `LedgerChecked` event, never a snapshot. An Edusky agreement with an unknown row fails only the Accounts that match it (the other Accounts of the login get their snapshot); the shape record of the row goes to the package storage key `ledger-diagnostics` (#367). A date in an Edusky row is a text that starts with `YYYY-MM-DD`, or an object whose `date` is such a text (a serialized date-time; the parser takes the first 10 characters). Any other object, array or value is a shape error. The shape record has `nested` for each row key whose value is an object: the key names and value classes of that object, one level, no value (#374). A reader must treat `outcome !== "ok"` as "could not check", not as "nothing to pay". The ledger is due when the check head is missing, or its outcome is `ok` and its `readAt` is older than 20 hours, or its outcome is not `ok` and its `readAt` is older than 6 hours (#374). So a failed read of the 04:40 UTC run is read again at the 12:40 UTC run, and a failed read of the 12:40 run is read again the next morning: at most one extra attempt for each failed read, none inside one run. The ledger step reuses the login of the Sessions step (the ActiveNow session, the Edusky access token, the Mondo session). It sends no Telegram message and logs counts only. Edusky Accounts with the same origin and login share one read. A Mondo snapshot has `entries: []`, a signed `balance` in grosze and `transfer: null`. Do not run extra manual organizer logins on the same day as the scheduled run.

## Config

`./configure` with `{ supabaseUrl, familyId, credentialKey }` (owner only) saves the deployment config in the package storage. Without it every export rejects with a message that names `./configure`.

## Secrets

Supabase requests go through the fetch of the Kody Key credential `supabase` (`credential("supabase")`, opened one time for each run). `SUPABASE_KEY` is a dedicated Supabase secret key (`sb_secret_...`) that Kody sends as the `apikey` header. The code sets no `apikey` and no `Authorization` header, and has no `{{secret:...}}` placeholder. `TELEGRAM_BOT_TOKEN` is used by `@tomiwu/telegram` through `secretName`; it is not in `kody.credentials`. The service logins (the names in `accounts.login_secret` / `password_secret`, `EDUSKY_CLIENT_SECRET` (Edusky only), and so on) are AES-256-GCM rows in the Supabase table `credentials`, decrypted in the run with the key from `./configure`. Never read, print or return their values.

## Smoke tests

1. `sessions` with `{}`: `errors` is empty and `sessions` is an array. Each Session has `childId` and `child`.
2. `stored-sessions` with `{}`: returns `accounts` and `sessions` (can be empty before the first journal pass). It needs no app login.
3. `after-school` with a `childId` from step 1 and today's `day`: returns `{ text }` (it can be empty on a day without classes).

## Edge cases

- One failing Account shows up in `errors` (for `./sessions`) or as a `partialFailures` entry (for `./scheduled`, no throw); the other Accounts still run. A ledger that failed or that a block stopped also gives an entry with `part: "ledger"`.
- An Account without an enabled Activity is an error.
- The first run of each scope (`<service>:<account id>`) is a silent Baseline: nothing is sent.
- Only updates that become `cancelled` or `moved` are sent. A change that starts within 24 hours is marked urgent.
- Mondo Sessions have no ID; a new time is a new Item.
- A transient Supabase or package-storage fault gets at most 3 attempts (`withTransientRetry`, #365). The organizer reads (Edusky, ActiveNow, Mondo) are never retried. The job runs at 04:40 and 12:40 UTC.
- The status rules were not seen on a real cancellation or move yet (see README, "Not verified").
- Delivery uses the external package `@tomiwu/telegram` (`send-message`). It must be installed in the same account.
- ActiveNow shows a profile picker after the login (profile forms or links). The reader selects the profile with the configured name (`group`, or the name of the Child). A missing, ambiguous or unsafe profile control is an error that names `profile selection` or `profile picker`; the reader never takes a default profile. `./activenow-billing-shape` gives `pageType` (`login`, `picker`, `panel`, `unknown`) and the redacted `finalPath`, also on an error.
