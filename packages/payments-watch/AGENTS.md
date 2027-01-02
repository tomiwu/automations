# Agent notes: @tomiwu/payments-watch

Builds ZBP payment QR codes for the Fees of the Organizers and sends them to the Recipients on Telegram with Paid and Skip buttons.

## Imports

```ts
import scheduled from "kody:@tomiwu/payments-watch/scheduled";
import onUpdate from "kody:@tomiwu/payments-watch/telegram-update";
import configure from "kody:@tomiwu/payments-watch/configure";
```

| Export | Input | Output | Side effects |
| --- | --- | --- | --- |
| `./scheduled` | Job event | `{ ok: true }`, or `{ ok: false, partialFailures: [{ part, service, outcome }] }` when a ledger is not fresh or a step failed (no throw) | Reads Fees and the saved ledgers (Journal), writes Payments, sends Telegram photos and texts. Never logs in to an organizer |
| `./telegram-update` | Webhook envelope or a Telegram update | `{ ok }` | Records Paid or Skip, edits the Telegram message |
| `./configure` | Deployment config | Config without secrets | Writes package storage |
| `./stored-payments` | `{ childId?, month? }` | `{ timezone, month, lastSavedAt, payments, fetches }`. Each Payment has `childId` (the Journal `child_id`). A Payment with no due day (`dueDay: null`, a balance-only debt) is included when its `month` is the month, and it is last | None. Reads Supabase only (3 fetches; 4 is the limit) |
| `./payment-qr` | `{ childIds? }` | `{ version: 1, generatedAt, partial, lastSavedAt, timezone, payments, fetches }`. Each Payment: `paymentId`, `childId`, `organizer`, `month`, `dueDate`, `amount`, `currency`, `status`, `method`, `qrPayload`, `qrUnavailableReason`, `qrValidUntil` | None. Reads Supabase (5 fetches) and the private transfer profiles of the package storage (no fetch). The only export that returns transfer data (the ZBP QR text). Writes nothing, sends no message, logs no QR text |
| `./deploy-smoke` | `{ month? }` | Fee and payment head counts, `lastSavedAt`, diagnosis codes, scheduled-check failure streak | None. Reads Supabase and package storage only |
| `./preview-payments` | `{}` | `{ generatedAt, partial, items: [{ organizer, child, amount, dueDate, delivery, status, reason? }], summary }`. `status`: `due`, `upcoming`, `scheduled_unverified`, `could_not_check` | None. Reads Supabase only. Writes nothing and sends no message |
| `./set-debt-alerts` | `{ debtAlertsEnabled: boolean }` | `{ debtAlertsEnabled }` | Sets only that flag in the stored config. Needs no `credentialKey`. Rejects other keys |
| `./transfer-profiles` | `{}` | `{ profiles, invalidAccountIds }`. Each profile: `accountId`, `recipientConfirmed`, `titleConfirmed`, `nrbLast4` | None. Reads package storage only. Never returns the full NRB or the recipient |
| `./due-day-rules` | `{}` | `{ rules, invalidServices }`. Each rule: `service`, `dueDay` (1 to 28) | None. Reads package storage only |
| `./set-due-day-rules` | `{ rules: { service, dueDay }[] }` | `{ rules }` | Replaces the due-day rules in package storage (key `due-day-rules`). A ledger charge of the Service is due on the rule day, and a stored `pending` Payment is read with it (Dashboard, `./stored-payments`, `./payment-qr`, debt alerts). A Payment that is not pending keeps its stored due day. Rejects an unknown Service, a day out of 1 to 28, unknown keys and a repeated Service |
| `./set-transfer-profiles` | `{ profiles: object[] }` | `{ profiles }` (the same safe summary) | Replaces the private transfer profiles in package storage (key `transfer-profiles`). Needs no `credentialKey`, leaves the deployment config alone. Rejects unknown keys and invalid profiles (the error names the `accountId`, never the NRB) |
| `./app` | HTTP request | HTML dashboard | Reads and writes Payments |

Do not call `./scheduled` or `./telegram-update` as a live test. They can message a real chat.

## Saved ledgers and the rollout order

`payments-watch` reads the ledgers that `activities-watch` saved (`ledger:<account id>`, `check:activities-watch:ledger:<account id>`). A ledger is fresh only when the check head has `outcome: "ok"` and is at most 26 hours old. Else the Account is `could_not_check`: no Payment, no QR, no cancel, one notice a day. Derived Payments need `dashboardReadJournal: true`; they are stored with `remindersEnabled` on or off. `remindersEnabled` (default `false`, a safe default that awaits the owner) is the only switch for notifications: when it is off, the run queues nothing, retires queued payment entries and makes no Telegram call; a stage that was due while off is recorded as `suppressed` and never sent. `debtAlertsEnabled` (default `false`, #361) is a narrow second switch: with `remindersEnabled` off, the run queues one `debt-alert` text with Paid and Skip a day (key `debt-alert:<payment id>:<local day>:<chat id>`) for each Payment that `qualifiesForDebtAlert` (`src/debt-alert.ts`) accepts, and nothing else; it sends no photo and records no sent stage. With `remindersEnabled` on it does nothing. `paymentPhotos` only picks the format when `remindersEnabled` is on. Only `payments-watch` delivers payment entries; the other watchers leave them in the Outbox (classifier in `@automations/librus-data`). Write payment entries only through `src/payment-outbox.ts`. Deploy the three watchers together. Rollout order, with no circular wait:

1. Deploy #288 and apply `0020_journal_ledger_kind.sql`.
2. Deploy #290, the `exact_title` QR title change, the multipart `sendPhoto` change and #309.
3. Run `./payments-consistency` (0 differences), then the owner sets `dashboardReadJournal: true` with `./set-dashboard-read-journal`.
4. After fresh `ledger:` heads exist, run `./preview-payments` and show the list to the owner.
5. Deploy `librus-watch`, `activities-watch` and `payments-watch` together (#344). With `remindersEnabled` off, the Payments are stored and nothing is sent.
6. After the owner approves, set `remindersEnabled: true` and `paymentPhotos: true`, and apply `0019_payments_projection.sql`.

## Transient faults

Supabase reads, the upsert of Payments and the append of Journal events, and the package storage `get` and `set`, get at most 3 attempts for a transient fault (#365, `withTransientRetry` of `@automations/shared`). A `PATCH` is not retried. A retry is one `warn` line. The job runs at 05:00 and 13:00 UTC, after `activities-watch` (04:40 and 12:40 UTC).

## Secrets

Supabase requests go through the fetch of the Kody Key credential `supabase` (`credential("supabase")`, opened one time for each run). `SUPABASE_KEY` is a dedicated Supabase secret key (`sb_secret_...`) that Kody sends as the `apikey` header. The code sets no `apikey` and no `Authorization` header, and has no `{{secret:...}}` placeholder. Telegram messages use the literal secret name `TELEGRAM_BOT_TOKEN`. The `sendPhoto` upload uses the fetch of the Kody URL credential `telegram-bot` (`credential("telegram-bot")` in `entry/common.ts`, opened only when a photo goes out; it holds `https://api.telegram.org/bot<token>` and Kody adds `/sendPhoto`). Do not change secrets. Never log or return a secret.
