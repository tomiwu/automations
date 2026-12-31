# System overview

This page shows the whole system on one screen. Details are in `docs/kody-deploy.md`.

## 1. The flow

```mermaid
flowchart LR
  Owner["Owner (computer with .env)"] --> Rekey["tools/admin/rekey.sh"]
  Rekey -->|encrypted logins| DB[(Supabase)]
  Rekey -->|key via ./configure| Kody["Kody packages"]
  Kody -->|reads every run| DB
  Kody -->|logs in, reads| Sites["School sites: Librus, ActiveNow, My School (Edusky), Mondo"]
  Kody -->|sends news| TG[Telegram]
  TG -.->|button taps| Kody
  Asst["Kids Automations assistant"] -->|asks for data| Kody
  Asst -->|adds / updates events| Cal["Google Calendar"]
  GH["GitHub: issue, PR, CI, deploy"] --> Kody
```

## 2. Who does what

| Who | Responsible for |
| --- | --- |
| Owner | Accounts, passwords, Kody secrets and secret approvals, approval of changes, the `.env` file on the own computer |
| Kids Automations assistant | Code changes through issues and PRs, routines, calendar sync, monitoring |
| Kody | Runs the packages: timed jobs, webhooks, the payments dashboard app |
| Supabase | Family settings, children, recipients, fees, encrypted logins (`credentials` table) |
| GitHub Actions | Tests every PR. After merge: deploys to Kody and runs database migrations |
| Telegram | Alerts to Recipients, Paid / Skip buttons for payments |
| Google Calendar | Where results end up (one calendar per child) |

## 3. Where logins and keys live

| What | Where | Who can see it |
| --- | --- | --- |
| School logins (Librus, ActiveNow, My School/Edusky with `EDUSKY_CLIENT_SECRET`, Mondo) | Supabase table `credentials`. AES-256-GCM, format `v1.<iv>.<ct>`, additional data `familyId:name` (`packages/shared/src/credentials.ts`) | Only package code that has the key |
| `CREDENTIAL_KEY` | Owner's `.env` and the storage of each package, set by `./configure` | Owner and packages. Never an agent. It cannot be a Kody secret: Kody never gives a credential value to package code (it gives a client with a bound `fetch`), and decryption needs the raw key |
| `SUPABASE_KEY` (dedicated Supabase secret key `sb_secret_...`, host `<ref>.supabase.co`) | Kody Key (provider `supabase`). Used by librus-watch, activities-watch, payments-watch. Kody injects it as the header `apikey` | Nobody reads it. Package code gets a bound `fetch`, not the value |
| `TELEGRAM_BOT_TOKEN` (Librus polling bot, host `api.telegram.org`) | Kody secret for `@tomiwu/telegram` (text and JSON methods) | Same |
| `telegram-bot` (`https://api.telegram.org/bot<token>`) | Kody URL credential. Used by librus-watch (documents) and payments-watch (QR photos) for multipart uploads | Same |
| `LIBRUS_USER`, `LIBRUS_PASSWORD` | Old Kody secrets. **Legacy, Owner can delete.** No package code reads them (logins are now in Supabase) | Nobody |
| Deploy token `KODY_DEPLOY_TOKEN` | GitHub environment secret (environment `kody`). A long token lasts 90 days at most and expires after 14 days unused | GitHub Actions deploy job |

A database leak alone gives only ciphertext. A package config leak alone gives a key with no data.

## 4. How requests are allowed

| Rule | In plain words |
| --- | --- |
| Secrets are credential clients | Code calls `credential("name")` with a literal name and gets a client with a bound `fetch`. Kody adds the value on the way out. The code has no `{{secret:...}}` placeholder. |
| Allowed hosts per secret | `SUPABASE_KEY` works only for the Supabase host. Librus secrets never go to `api.telegram.org`. |
| Approval per package | The Owner must allow a package in Kody before it can use a secret. |
| Webhooks | A webhook uses a secret URL (`url-secret` verification). |
| ActiveNow | At most one fetch per 24 h per account. Results are cached. After a block (HTTP 403) wait 24 h. No retry. No header tricks. |
| My School (Edusky) | The login uses GET, because Cloudflare blocks POST from a data-center network (`packages/activities-watch/src/edusky-source.ts`). |

## 5. What starts each job

| Package / job | Cron (`package.json`) | What it does |
| --- | --- | --- |
| librus-watch `scheduled-check` | `30 4,12 * * *` | New Librus items to Telegram |
| librus-watch `login-recovery` | `30 5,13 * * *` | One later pass after a Librus login timeout |
| activities-watch `scheduled-check` | `40 4,12 * * *` | Cancelled or moved after-school classes to Telegram |
| payments-watch `scheduled-check` | `0 5,13 * * *` | Due fees to Telegram with a ZBP QR code |
| librus-watch webhook `telegram` | Owner taps Paid / Skip | Forwards the `pay:` press to payments-watch, which marks the fee in Supabase |
| payments-watch app (dashboard) | Owner opens it and logs in | Shows fees and payments |

Kody reads the cron expressions in UTC. The jobs set no cron time zone. The table shows the local time in Warsaw:

| Cron (UTC) | Warsaw, winter (UTC+1) | Warsaw, summer (UTC+2) | Job |
| --- | --- | --- | --- |
| 04:30 | 05:30 | 06:30 | librus-watch, morning run |
| 04:40 | 05:40 | 06:40 | activities-watch, morning run |
| 12:30 | 13:30 | 14:30 | librus-watch, afternoon run |
| 12:40 | 13:40 | 14:40 | activities-watch, afternoon run |
| 05:00 | 06:00 | 07:00 | payments-watch, morning run |
| 13:00 | 14:00 | 15:00 | payments-watch, afternoon run |

### Retry of transient faults (#365)

A short platform fault must not make a run lose its data until the next run. `withTransientRetry` (`packages/shared/src/transient-retry.ts`) runs an operation at most 3 times, with a backoff of 500 ms and 1.5 s and a jitter. It retries only the D1 overload error of the Kody package storage, HTTP 429, 502, 503 and 504, a fetch timeout or abort, and a network `TypeError` of fetch. Any other error (HTTP 4xx, a parse error, a fetch cap error, `LedgerReadFailure`) is final. Each retry writes one `warn` line with the operation, the attempt and the error class, and no value.

- `kodyStorage()` retries `get` and `set` of the package storage. Only `kody.ts` may name `packageStorage` (a test checks it).
- Supabase: every read is retried. A write is retried only when it is idempotent: an upsert with an `on_conflict` key, or the append of Journal events (after a lost answer, the retry reads the stream heads and takes "same stream, seq and content hash" as saved). A `PATCH` is not retried.
- Librus: a login timeout gets one more full login after a backoff (at most 2 login attempts for each Account in a run), but not below the fetch reserve.
- The organizer reads (Edusky, ActiveNow, Mondo) are not retried. Each retry is one counted fetch.

## 6. How results get back to the assistant and into Google Calendar

| Routine | When (Europe/Warsaw) | What happens |
| --- | --- | --- |
| Librus → Child A calendar | 07:15, hourly 14:00–20:00, 22:00 | Reads the stored Lessons and homework from Kody (`./stored-lessons`, Supabase only), compares with the calendar, adds or updates events |
| Activities → Child B calendar | 07:20 and 18:20 | Reads the stored Sessions from Kody (`./stored-sessions`, Supabase only), adds or updates events |
| Loop monitor | Every 30 min while the Sandcastle loop runs | Reports only merges and problems |

| Calendar rule | Example |
| --- | --- |
| Lesson title: `<Child>: <nr>. <subject>` | `Child: 3. Math` |
| Test or homework | In the title. Reminder at 16:00 the day before |
| Grades | In the lesson description |
| Teacher message | In that teacher's next lesson, or its own event |
| Recurring events without a sync key | Never delete them |

Where each kind of `./events` event goes in the calendar:

| Kind | Calendar |
| --- | --- |
| `meeting`, `trip`, `terminarz` (dated) | Dated event on its `date` (and `endDate` for a range) |
| `dayOff` (school or class) | Dated event, all-day for the range. No popup |
| `announcement`, `message` without a date | All-day event on the local day of `firstSeen` |
| `message` from a teacher | Also a note in the next lesson of that teacher |
| `grade` | In the description of the lesson on its `date` |
| `meeting`, `trip` | Popup at 16:00 on the day before |

Data in `item_details`, `journal_events` and the Outbox is kept forever. No job deletes rows (the `daily-purge` job was removed in #154).

The calendar sync must use the stored exports `./stored-lessons`, `./stored-sessions` and `./stream-history`. They read the Journal in Supabase and make no Librus or app request. Do not use `./lessons`, `./calendar`, `./upcoming` and `./sessions` for the sync. They log in to the Services and stay for manual use. For `./stored-lessons`, `lastSavedAt` is the time of the last check, not of the last good read: use `lastTimetableOkAt`, `lastHomeworkOkAt` and `lastCheck.failedParts` to find stale data. For `./stored-sessions`, an old `lastSavedAt` means stale data. See ADR 0006.

Fetch budget: the Kody free plan allows 2500 outbound fetches in a UTC week. Each run logs its fetch count. Names are cached for 7 days, config loads in one request and writes are batched (`packages/librus-watch/README.md`). `./events` and the stored exports read Supabase only. The journal step adds about 2 to 4 Supabase fetches for each Child and pass.

Routines only read from Kody. The Owner hears only about changes or failures. The routines live in the assistant, not in this repository.

## 7. How code changes ship

1. A GitHub issue (label `Sandcastle` and `priority: …`).
2. The Sandcastle loop writes the code and opens a PR.
3. All CI checks are green. No direct pushes to main.
4. Squash merge. The deploy workflow publishes private packages to Kody. Migrations update Supabase. To roll back, deploy the previous version.

## 8. What to do when…

| Situation | Do this | Deploy needed? |
| --- | --- | --- |
| A password changed | Edit `.env`, then `git checkout main && git pull && bash tools/admin/rekey.sh` | No |
| New `CREDENTIAL_KEY` wanted | Run `rekey.sh` (new key, re-encrypts all, calls `./configure`) | No |
| Check one stored login without showing it | `admin verify-credential` (see `docs/kody-deploy.md`) | No |
| Code must change | Issue, PR, green CI, auto deploy | Automatic |
| A package asks for a secret | Owner approves it in Kody | No |

> Why no deploy after rekey: each package reads its config (with the key) again on every run.

## 9. Known open items

| Item | Status |
| --- | --- |
| Telegram webhook for payments buttons (use the `librus-watch` webhook `telegram`; see its README) | **to confirm** |
| Allow `SUPABASE_KEY` for payments-watch (dashboard) | **to confirm** |
| Legacy Kody secrets to delete (Owner) | open |
