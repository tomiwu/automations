# Agent notes: @tomiwu/librus-watch

Watches Librus Synergia for one Family and sends new Items (grades, messages, announcements, trips, homework, absences, substitutions, lessons, parent meetings, school days off, class days off) to the Recipients on Telegram. The config lives in Supabase.

## Imports

```ts
import children from "kody:@tomiwu/librus-watch/children";
import lessons from "kody:@tomiwu/librus-watch/lessons";
import upcoming from "kody:@tomiwu/librus-watch/upcoming";
```

| Export | Input | Output | Side effects |
| --- | --- | --- | --- |
| `./children` | none | `{ children: { id, name, calendar_id }[] }` | none (read-only) |
| `./lessons` | `{ childId? }` | Lessons of the next 14 days | logs in to Librus, read-only |
| `./calendar` | `{ childId? }` | Lessons and upcoming homework and tests of the next 14 days, one login | logs in to Librus, read-only |
| `./upcoming` | `{ childId?, days? }` | homework and tests with their Lesson | logs in to Librus, read-only |
| `./stored-lessons` | `{ childId?, from?, to? }` | `{ childId, child, timezone, from, to, lastSavedAt, lastTimetableOkAt, lastHomeworkOkAt, lastCheck, lessons, homework }`. `lastSavedAt` is the time of the last check, NOT of the last good read: use `lastTimetableOkAt` and `lastHomeworkOkAt` (`null` for an old head or a part that never succeeded). `lastCheck` is `{ timetableOk, homeworkOk, failedParts }`. A Lesson on a Librus day off has `status: "cancelled"`, `cancelled: true` and `cancelReason: { reason: "day_off", sourceStream, sourceId }`. Each Lesson and homework entry has `childId` (the Journal `child_id`), `vanished`, `seq`, `lastChanged` | none (reads Supabase only, 4 fetches at most) |
| `./stream-history` | `{ stream }` | `{ stream, events, state }`. `state` is `null` for an unknown stream | none (reads Supabase only, 1 fetch) |
| `./events` | `{ childId?, from?, to?, since? }` | `{ childId, child, from, to, since, events }`. Each event: `id`, `kind`, `date`, `endDate`, `start`, `end`, `title`, `text`, `sender`, `subject`, `category`, `sourceUpdatedAt`, `firstSeen` | none (reads Supabase only, no Librus login) |
| `./telegram` | Telegram update or webhook envelope | `{ ok: true }` | Webhook only. Forwards `pay:` presses to `payments-watch`. Do not call it as a live test. |
| `./login-recovery` | none | `{ ok: true, fetches }`, or `{ ok: false, partialFailures, fetches }`, as `./scheduled`. Without a fresh marker: `{ ok: true }` with 0 fetches | runs the same pass as `./scheduled` one time, only after a scheduled run had a Librus login timeout (job `login-recovery`, 05:30 and 13:30 UTC). Do not call it as a test: it can send real messages |
| `./scheduled` | none | `{ ok: true, fetches }`, or `{ ok: false, partialFailures: [{ part, service, outcome }], fetches }` when a part failed (no throw, data stays saved) | runs the Watchers, writes Items and the Outbox, sends Telegram messages |

`./scheduled` (job `scheduled-check`, `30 4,12 * * *`) and `./login-recovery` (job `login-recovery`, `30 5,13 * * *`) are the jobs in `package.json` (`kody.jobs`). Do not call them as a test: they can send real messages.

## Stored content

The Watchers store the full content of each new Item in the Supabase table `item_details`. The meetings and days-off Watchers send no Notification; the Morning report lists them. `./events` reads this table. `from` and `to` are `YYYY-MM-DD`; `since` is an ISO time for `firstSeen` (default 7 days ago). Data is kept forever: no job deletes `item_details`, `journal_events` or Outbox rows. Changed content adds a new row with a new event `id`.

## Journal

`./scheduled` appends Lesson and homework events to the append-only table `journal_events` (ADR 0006). It uses only data that the run read already. The calendar sync must use `./stored-lessons` (and `./stream-history` for one stream). It must not use `./lessons`, `./calendar` and `./upcoming`: those log in to Librus and stay for manual use. `from` defaults to today, `to` to `from` + 13 (at most 60 days). Check `lastTimetableOkAt`, `lastHomeworkOkAt` and `lastCheck.failedParts` for stale data. Do not use `lastSavedAt` for this: a failed run moves it. Nothing changes or deletes a Journal event.

## Config

`./configure` with `{ supabaseUrl, familyId, credentialKey }` (owner only) saves the deployment config in the package storage. Without it every export rejects with a message that names `./configure`.

## Secrets

Supabase requests go through the fetch of the Kody Key credential `supabase` (`credential("supabase")`, opened one time for each run). `SUPABASE_KEY` is a dedicated Supabase secret key (`sb_secret_...`) that Kody sends as the `apikey` header. The code sets no `apikey` and no `Authorization` header, and has no `{{secret:...}}` placeholder. `TELEGRAM_BOT_TOKEN` is used by `@tomiwu/telegram` for text. The document upload uses the fetch of the Kody URL credential `telegram-bot` (`credential("telegram-bot")` in `entry/common.ts`, opened only when a document goes out; it holds `https://api.telegram.org/bot<token>` and Kody adds `/sendDocument`). The service logins (the names in `accounts.login_secret` / `password_secret`, and so on) are AES-256-GCM rows in the Supabase table `credentials`, decrypted in the run with the key from `./configure`. Never read, print or return their values.

## Smoke tests

1. `children` with `{}`: returns at least one Child. This proves the config and the Kody Key `SUPABASE_KEY`.
2. `lessons` with `{ childId }` from step 1: returns Lessons. This proves the Librus login. Do not pass `days`; `lessons` rejects it.
3. `upcoming` with `{ childId, days: 7 }`.
4. `events` with `{ childId }`: returns `events` (can be empty). It needs no Librus login.
5. `stored-lessons` with `{ childId }`: returns `lessons` and `homework` (can be empty before the first journal pass). It needs no Librus login.
6. `stream-history` with a `stream` from step 5: returns the `events` of that stream.

## Edge cases

- Without `childId`, `lessons` and `upcoming` need a Family with exactly one Child with Librus; otherwise they reject.
- The first run of each scope (`<watcher>:<child id>`) is a silent Baseline: nothing is sent.
- A failing Account or Watcher does not stop the others. `./scheduled` does not reject for these failures. It returns `{ ok: false, partialFailures }` (service names and outcome codes only) and logs one `error` line with the count (#366). It rejects only for a fault that stops the run, for example a config fault.
- Login recovery (#375): a scheduled run with a Librus login timeout writes the marker `librus-login-recovery` (`{ failedAt, recovered }`) in the package storage. `login-recovery` runs 60 minutes later. It does nothing (no Librus and no Supabase request) without a marker, with a marker older than 3 hours, or after a recovery. Otherwise it runs one pass, then clears the marker or sets `recovered: true`. At most one recovery for each failed run. The Morning report goes out in the recovery pass only when the failed run was a report run and queued none (the report key stops a duplicate). A scheduled run that logs in clears the marker.
- Librus maintenance windows make the login fail; retry later instead of changing config.
- A Librus login timeout gets one more login attempt after a backoff (at most 2 attempts for each Account in a run), but not below the fetch reserve. Supabase and package-storage faults that are transient get at most 3 attempts (`withTransientRetry`, #365). A retry shows as a `warn` line `retry <operation> attempt=<n>/3 ...`. A fault that is not transient is not retried.
- Exports that take no input reject any non-empty object.
- Delivery uses the external package `@tomiwu/telegram` (`send-message`). It must be installed in the same account.
