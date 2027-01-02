# automations

![TypeScript](https://img.shields.io/badge/TypeScript-Node%2022%2B-3178c6)
![Database: Supabase](https://img.shields.io/badge/database-Supabase-3ecf8e)
![License: MIT](https://img.shields.io/badge/license-MIT-blue)

automations is a set of watchers for school and after-school activity apps. The watchers find new items (grades, messages, lessons, sessions) and send notifications to recipients on Telegram, in the language of each recipient.

The code runs on the [Kody](https://kody.codes) platform. A runtime interface lets plain Node run it later.

## Key features

- **Four service watchers:** Librus, ActiveNow, Edusky and Mondo.
- **Telegram notifications** with an outbox. A repeated run does not send the same notification twice.
- **Two languages.** All user text is in i18n catalogs (`pl`, `en`). Each recipient gets its own language.
- **Payment notices.** `payments-watch` creates payment notices from organizer ledgers saved in the journal, with preview mode, optional exact transfer titles, multipart Telegram QR photos, Paid and Skip buttons, the organizer and activity name, the actual payment date and the confirmation source, ZBP QR data for pending bank transfers, transfer QR codes from private organizer transfer profiles when a ledger gives no transfer data, optional Telegram alerts for debt and overdue payments only (`debtAlertsEnabled`), configurable due days for monthly ledger charges, and a payments dashboard. `payments-watch` never logs in to an organizer and the bot never pays (ADR 0005).
- **Event journal.** An append-only journal records what the jobs saw, including daily organizer billing ledgers from ActiveNow, Edusky and Mondo (ADR 0006). Read-only exports give stored lessons, sessions, ledgers and payments to other tools, for example a calendar sync.
- **Encrypted logins.** Service logins are AES-256-GCM ciphertext in Supabase (ADR 0001). The database holds only the names of secrets.
- **Configuration in the database.** One deployment serves one family. The code has no hard-coded person.
- **Privacy gate.** `npm run privacy` checks tracked files for personal data. It prints places and categories, never values.
- **Reliable runs.** A short platform fault (database overload, HTTP 429 or 5xx, a login timeout) gets at most three attempts with backoff. Each part of a run records its own last success time, and a partial failure is reported as `ok: false`. One bad organizer agreement fails only its own account, and unknown ledger rows give shape diagnostics without personal data. A failed ledger read is tried again at the next run, and a Librus login timeout gets one later recovery run.
- **Synthetic tests.** All tests use fakes and invented data. They need no service account, no database project, no Telegram bot and no network.

## Quick start

You need Node.js 22 or later.

```sh
npm ci
npm test
```

All checks before a push:

```sh
npm run check
```

To configure your own family, see [docs/supabase-setup.md](docs/supabase-setup.md), [docs/adding-a-child.md](docs/adding-a-child.md) and [docs/kody-deploy.md](docs/kody-deploy.md).

## How it was built

The project started on 21 October 2026. Each change was one GitHub issue, built by an automated agent loop, and merged only when all CI gates were green.

1. **Shared base (21 Oct).** A monorepo with CI, a `Runtime` interface with Kody and Node implementations, the Supabase schema with row-level security and a restricted role, and a `StorageAdapter` with an in-memory fake and contract tests.
2. **Watchers ported (21 to 22 Oct).** The Librus, ActiveNow, Edusky and Mondo watchers moved into the monorepo and read their configuration from storage. An admin CLI adds families, children, accounts and recipients.
3. **Secrets and deploy (22 Oct).** Encrypted service credentials in Supabase, and CI that applies migrations and deploys to Kody after green checks on `main`.
4. **Payments (23 Oct).** Fees and payments tables, a transfer QR code builder, a payment engine, QR photos with Paid and Skip buttons in Telegram, and a dashboard.
5. **Event journal (9 to 10 Nov).** An append-only journal with stream heads, read-only stored exports, and a pure calendar plan that creates and updates events but never deletes them.
6. **Public release and hardening (11 Nov to 8 Dec).** Personal data removed, a privacy CI gate, message attachments delivered to Telegram, real billing pages read for payments, and a switch of the dashboard to the journal behind a flag.
7. **Journal-driven ledgers and payments (22 to 23 Dec).** `activities-watch` reads ActiveNow, Edusky and Mondo ledgers once a day and saves them to the journal with a read-only export. `payments-watch` derives payments from those saved ledgers, supports preview mode and exact QR transfer titles, and uploads QR photos through multipart Telegram `sendPhoto`.
8. **Payment confirmations (28 to 29 Dec).** `payments-watch` shows the organizer and activity name, stores the actual payment date and the confirmation source, keeps ledger payments when reminders are off, and exports ZBP QR data for pending bank transfers. Telegram payment buttons use the existing webhook. An offline end-to-end test goes from organizer data to a paid confirmation. Diagnostic exports have a size limit, and the pre-push hook runs only the type, test, secret and personal-data checks.
9. **Debt alerts and reliable runs (29 to 31 Dec).** `payments-watch` can send one Telegram alert with Paid and Skip for each debt or overdue payment, behind the flag `debtAlertsEnabled` (default off). Private organizer transfer profiles give transfer QR codes for balance-only debts and card-only payments. Kody runs retry short platform faults, report partial failures with a last success time for each part, and isolate one bad organizer agreement with privacy-safe shape diagnostics. On 30 to 31 Dec, the stored payments export also includes balance-only debts without a due date, a failed Edusky ledger is tried again at the next run, a Librus login timeout gets one later recovery run, and the payments dashboard logs a sanitized error class when the app returns HTTP 503.
10. **Configurable due days (2 Jan 2027).** A monthly fee can be due later than the day of its ledger charge. A due-day rule (service and day 1 to 28) sets the due day, the notice day and the reminder day of new fees. Pending stored payments use the same rule, so a fee is not overdue too early. Paid, skipped and cancelled payments keep their stored due day.

```mermaid
flowchart LR
  S["School and activity services: Librus, ActiveNow, Edusky, Mondo"] --> W["Watchers"]
  W -- "new items" --> ST["StorageAdapter"]
  ST --> DB[("Supabase: config, encrypted logins, outbox, journal")]
  W --> OB["Outbox: one entry per recipient"]
  OB --> N["Notifier"] --> TG["Telegram: notifications, Paid / Skip buttons"]
  DB --> EX["Stored exports (read-only)"] --> CAL["Calendar sync"]
  RT["Runtime interface: Kody or Node"] -.-> W
```

## Documentation

| Document | Content |
| --- | --- |
| [docs/overview.md](docs/overview.md) | The whole system on one screen |
| [docs/architecture.md](docs/architecture.md) | Architecture and rules |
| [docs/PRD.md](docs/PRD.md) | Product requirements |
| [docs/adr/](docs/adr/) | Architecture decisions |
| [CONTEXT.md](CONTEXT.md) | Glossary of the domain words |
| [docs/supabase-setup.md](docs/supabase-setup.md) | Database setup |
| [docs/kody-deploy.md](docs/kody-deploy.md) | Deploy to Kody |
| [docs/running-on-node.md](docs/running-on-node.md) | Run on plain Node |
| [tools/privacy-check/README.md](tools/privacy-check/README.md) | Privacy gate |
| [docs/adding-a-child.md](docs/adding-a-child.md) | Add a child to a family |
| [examples/seed.example.json](examples/seed.example.json) | Example seed data |
| [CONTRIBUTING.md](CONTRIBUTING.md) | How to contribute |
| [SECURITY.md](SECURITY.md) | Security policy |
| [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) | Code of conduct |

## Optional agent loop of the maintainer

`.sandcastle/` and `scripts/sandcastle-loop/` are optional development tooling of the maintainer. They run an agent loop that works on the issues of the repository. They are not necessary to run the packages, the tests or the admin CLI. You can ignore them.

## Licence

MIT. See [LICENSE](LICENSE).
