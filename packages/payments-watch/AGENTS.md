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
| `./scheduled` | Job event | Run summary | Reads Fees and the saved ledgers (Journal), writes Payments, sends Telegram photos and texts. Never logs in to an organizer |
| `./telegram-update` | Webhook envelope or a Telegram update | `{ ok }` | Records Paid or Skip, edits the Telegram message |
| `./configure` | Deployment config | Config without secrets | Writes package storage |
| `./stored-payments` | `{ childId?, month? }` | `{ timezone, month, lastSavedAt, payments, fetches }`. Each Payment has `childId` (the Journal `child_id`) | None. Reads Supabase only |
| `./deploy-smoke` | `{ month? }` | Fee and payment head counts, `lastSavedAt`, diagnosis codes, scheduled-check failure streak | None. Reads Supabase and package storage only |
| `./preview-payments` | `{}` | `{ generatedAt, items: [{ organizer, child, amount, dueDate, delivery, status, reason? }], summary }`. `status`: `due`, `upcoming`, `scheduled_unverified`, `could_not_check` | None. Reads Supabase only. Writes nothing and sends no message |
| `./app` | HTTP request | HTML dashboard | Reads and writes Payments |

Do not call `./scheduled` or `./telegram-update` as a live test. They can message a real chat.

## Saved ledgers and the rollout order

`payments-watch` reads the ledgers that `activities-watch` saved (`ledger:<account id>`, `check:activities-watch:ledger:<account id>`). A ledger is fresh only when the check head has `outcome: "ok"` and is at most 26 hours old. Else the Account is `could_not_check`: no Payment, no QR, no cancel, one notice a day. Derived Payments need `dashboardReadJournal: true` and `remindersEnabled: true` (default `false`, a safe default that awaits the owner). Rollout order, with no circular wait:

1. Deploy #288 and apply `0020_journal_ledger_kind.sql`.
2. Deploy #290, the `exact_title` QR title change, the multipart `sendPhoto` change and #309.
3. Run `./payments-consistency` (0 differences), then the owner sets `dashboardReadJournal: true` with `./set-dashboard-read-journal`.
4. After fresh `ledger:` heads exist, run `./preview-payments` and show the list to the owner.
5. After the owner approves, set `remindersEnabled: true` and `paymentPhotos: true`, and apply `0019_payments_projection.sql`.

## Secrets

The package has no `{{secret:...}}` placeholder. It declares two Kody credential needs: `supabase` (a Key; Kody adds `Authorization: Bearer <JWT of automations_watcher>`; the code opens it one time for each run and sends the public `apikey` header itself) and `telegram-bot` (a URL credential `https://api.telegram.org/bot<token>`; only the `sendPhoto` upload opens it and posts to `/sendPhoto`). Telegram messages use the literal secret name `TELEGRAM_BOT_TOKEN` through `@tomiwu/telegram`. Do not change secrets. Never log or return a secret.
