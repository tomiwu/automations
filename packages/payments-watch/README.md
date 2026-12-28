# @tomiwu/payments-watch

Builds ZBP payment QR codes for the Fees of the Organizers. The bot never pays (see ADR 0005).

## How it works

- `buildZbpText` makes the content `NIP|PL|NRB|AMOUNT|RECIPIENT|TITLE|||`.
- The NIP is 10 digits or empty. The NRB has 26 digits. Both need a correct checksum.
- The amount is in grosze, with at least 6 digits and leading zeros. An amount of 0 is rejected.
- The recipient is cut to 20 characters. The title is cut to 32 characters. A character that is not allowed becomes a space.
- The QR title is `<agreement or payer ID> <child first name> <MM/YYYY>` (`buildQrTitle`, example with invented data: `AB12CD34/2026 Child 12/2026`). The ID is the optional `payer_id` of the Fee (migration 0018, `set-fee --payer-id`). When it is missing, the title is the Fee title plus the month. A title that is too long loses the end of the name part first. The month stays. When the Fee has `exact_title = true` (migration 0021, `set-fee --exact-title`), the head is never cut to fit the month: the title is the complete head (at most 32 characters), and ` MM/YYYY` is added only if the whole title is 32 characters or less. The first Notification, the reminder and the Dashboard QR preview use the same function (`buildPaymentZbpQr`).
- The full text has 160 characters or less.
- `buildZbpQr` gives `{ text, png }`. The PNG uses UTF-8, error correction L and a border of 4 modules.
- The package must not use an npm dependency whose package root uses a CommonJS `require` of a Node built-in. Kody loads the package root also for a deep subpath import, and the ESM bundle fails at load time (`Dynamic require of "fs" is not supported`). The PNG is encoded in `src/png.ts` and the QR matrix comes from `uqr` (pinned to an exact version, because Kody resolves npm dependencies from the public registry). `src/kody-bundle.test.ts` bundles every Kody entry and the root of every npm package that the runtime sources import, with the Kody bundler options, and fails on `__require("<Node built-in>")`.

## Fee sources

- A `FeeSource` has `amountFor(fee, month)`. It gives `{ feeId, month, amount, source }` or `undefined`.
- `createConfigFeeSource` gives the `amounts` value of the Fee for the month, with `source: "config"`. It gives `undefined` when the month has no amount. The engine ignores an amount of 0.

- `parseOrganizerAmount(html, month)` reads the amount in grosze from the fee table of an Organizer page (`table.fees`, one `tr[data-month="YYYY-MM"]` with a `.amount` cell). It gives `undefined` for a month with no amount. It throws when the page has no fee table.
- `createWebFeeSource` is the page source. A Fee with a `sourceUrl` gets one GET of that page with `Runtime.fetch`. The page amount wins (`source: "page"`). When the config has a different amount, it stays in `configAmount`.
- `parseFeePage(type, html, month)` has one parser for each Organizer type: `edusky` (`table.edusky-charges`), `mondo` (`.mondo-fees`) and `plain` (`table.fees`, the same as `parseOrganizerAmount`). Each gives grosze, or `undefined` for a month with no amount. Each throws when its fee list is not in the page.
- `organizerTypeOf(url)` picks the type from the host name of the `sourceUrl` (`edusky` or `mondo` in the name). Other hosts are `plain`. An Organizer with no fees on its page has no `sourceUrl` and uses the config only.
- A Fee with an `accountId` of a ledger Service (`activenow`, `edusky`, `mondo`) takes its amount from the saved ledger (see "Saved ledgers"). `payments-watch` never logs in and never fetches an organizer site for it.
- A Fee without a `sourceUrl`, a page without the month, or a failed page gives the config amount. A failed page also queues one failure Notification a day for each Recipient of the Child (`failure:<fee id>:<day>:<chat id>`).
- `./scheduled` uses the saved-ledger source (`createLedgerFeeSource`). Its fallback for a Fee with no ledger Account is the page source.

## Payment engine

- `runPayments` reads the Family config, the Fees and a `FeeSource`. It uses the day and month in the Family time zone.
- On `notifyDay` or later, an enabled Fee with an amount above 0 gets one `pending` Payment for the month. An existing Payment is not made again.
- Each Recipient of the Child gets one Outbox entry with the key `payment:<payment id>:<chat id>`.
- On `reminderDay` or later, a `pending` Payment gets one reminder with the key `payment:<payment id>:<chat id>:reminder`.
- A `paid`, `skipped` or `cancelled` Payment gets no Notification. A repeated run queues nothing twice.
- A Fee that is disabled (`enabled = false`) while the Payment of the current month is `pending` gets one `PaymentCancelled` (`cancelReason: "fee_disabled"`, `cancelledAt`) and the status `cancelled` (payments contract v0.2 section 3b). One pass is enough. A `paid` or `skipped` Payment stays. Paid/Skip on a cancelled Payment changes nothing and answers "This Payment is cancelled". Its Outbox entries are dropped. The Dashboard shows it under "Cancelled" only (not in next due, not in spend).
- Organizer cancel (payments contract v0.2 section 3b): `readFeePage(type, html, month)` gives `listed`, `cancelled` (the charge row is marked cancelled), `absent` (other charges are in the page, this one is not), `withdrawn` (the page shows the Child as not enrolled) or `empty` (no charge found). The web source keeps this as the `observationFor(fee, month)` of the one GET it already makes (no new fetch). A failed, capped or skipped GET, a page without the fee list, and an `empty` page give no observation: they never count and never cancel.
- A pending Payment that exists at the start of the pass counts one step for each successful pass with the same candidate (`organizer_void` for `cancelled` or `absent`, `organizer_withdrawn` for `withdrawn`). After `CANCEL_AFTER` = 2 steps the pass appends one `PaymentCancelled` with `cancelReason` and `cancelEvidence` (`<host type>:<code>`, for example `plain:charge_absent`), and sets the status to `cancelled`. A pass that lists the charge resets the count. The counters are in the package storage (key `organizerCancelCounters`, passed as `counters`), not in the Journal. They are saved after the append; without `counters`, an Organizer page cancels nothing. A `paid` or `skipped` Payment is not changed.
- When the charge is listed again after an `organizer_void` or `organizer_withdrawn` cancel, the pass appends a new `PaymentDue` on the same stream (next `seq`, without the cancel fields) and the status is `pending` again (`reopenCancelledPayment`). A `fee_disabled` cancel stays.

## Journal dual write

- `runPayments` reads the heads of the `payment:` streams once. For each due Fee with an amount above 0 it plans `PaymentDue` or `PaymentChanged` (`planPaymentDue`). It appends all events of the pass, with one `CheckCompleted` for each Child that has an enabled Fee, in ONE `appendEvents` call. A failed pass appends the Payment events and no `CheckCompleted`.
- A pending Payment with a changed amount gets `updatePendingAmount` (`amount`, `amount_source`). A `paid` or `skipped` Payment gets no event and no change. `fees` is never changed.
- `runPaymentsWatch` records which Payment keys the delivery sent. `recordSent` then appends `PaymentChanged` with `notifiedAt` (first Notification) or `remindedAt` (reminder), the same amount and amount source, and sets `notified_at` or `reminded_at` (`markPaymentSent`). A failed append (for example a `seq` conflict) changes nothing.
- The journal payload has no QR text, account, NIP, title, recipient name or source URL.
- The Outbox keys do not change. There is no new site fetch.

## Decision steps

- `decidePayment` (`src/decision.ts`) is used by the Telegram callback and the Dashboard, after their Recipient or allowlist check.
- It reads the head of the stream `payment:<childId>:<feeId>:<month>` and plans the decision with `planPaymentDecision`. It appends `PaymentPaid` or `PaymentSkipped`, then calls `setPaymentStatus` (dual write, projection).
- When the head is missing (a Payment made before the Journal), it first plans `PaymentDue` from the projection row. Both events go in ONE `appendEvents` call.
- A Payment that is not `pending`, a decided head, or a failed append (for example a `seq` conflict) changes nothing. It gives `false`.

## Notifier

- The port `Notifier.sendPayment(recipient, notice, qr)` takes the Recipient, a `PaymentNotice` (`child`, `fee`, `payment`) and the QR code.
- `createTelegramNotifier` is the v1 adapter. It calls `sendPhoto` with the QR PNG, a caption and two inline buttons.
- QR photo delivery (`payment-delivery.ts`): when the deployment config has `paymentPhotos: true`, the scheduled pass sends each Payment entry of the Outbox (`payment:<id>:<chat>` and `payment:<id>:<chat>:reminder`) with the Notifier, not as text. The reminder is the same `sendPhoto` as the first Notification: the QR code is built again at send time from the Fee and the Payment amount (page over config), the caption starts with "Reminder: not paid yet." ("Przypomnienie: brak wpłaty."), and it has the Paid and Skip buttons. An entry is not sent (it is marked delivered) when the Payment is not `pending` any more, when `remindedAt` (or `notifiedAt` for the first Notification) is set already, or when the Fee or Payment is missing. A failed `sendPhoto` keeps the entries of that chat for the next pass and is returned as a failure.
- `paymentPhotos` is off by default. It only picks the format when `remindersEnabled` is on: a QR photo, or a text with Paid and Skip. With `remindersEnabled` off, `paymentPhotos` does nothing. Do not turn it on before the owner approves the `./preview-payments` list (#309).
- `sendPhoto` path (`telegram-photo.ts`, used by `createTelegramClient` in `entry/common.ts`): a `multipart/form-data` POST to the relative path `/sendPhoto` with the `fetch` of the Kody URL credential `telegram-bot`, which holds `https://api.telegram.org/bot<token>` (Kody adds the path and keeps the headers and the bytes). The parts are `chat_id`, `caption`, `reply_markup` (JSON, when present) and `photo` (`filename="qr.png"`, `Content-Type: image/png`, the PNG bytes unchanged). `credential("telegram-bot")` is opened only inside this upload, with a literal key in `entry/common.ts`, so a missing credential does not stop the text messages. The code never sees the token, and has no `{{secret:...}}` placeholder. A non-photo method (for example `editMessageCaption`) still goes through the Kody `telegram` package `request` export, which takes JSON only. A failed upload throws an error with the HTTP status only, and no error contains the token. A contract test with a fake `fetch` and a fake token checks the exact request.
- The callback data is `pay:<payment id>:paid` and `pay:<payment id>:skip`.
- The caption and the button names come from the pl/en catalogs in the language of the Recipient. The caption shows the Child, the Organizer, the month, the amount, the due date and the amount source.
- When the Payment amount comes from the page and the config has a different amount for the month, the caption shows both amounts.
- `createTelegramHttpClient(fetch, token)` is a `TelegramClient` that posts to the bot API. The token is the existing `TELEGRAM_BOT_TOKEN`. No new secret is needed.

## Cancel edit

- A `paid` Payment that the Organizer no longer lists (same N=2 pass rule and reset rules as the Organizer cancel) gets the refund-check flag `payments.refund_check_at` (migration 0014, `flagRefundCheck`). No Journal event is made and the status stays `paid`. Each Recipient of the Child gets one notice (Outbox key `refund-check:<payment id>:<chat id>`). The Dashboard shows the flag on the paid row. A `skipped` or `cancelled` Payment gets nothing.
- When a QR photo is sent (first Notification or reminder), the Telegram message ID is stored in the Outbox row (`outbox.message_id`, migration 0013, `recordMessageId`). It is a delivery field like `delivered_at`. It is not in the Journal.
- `editCancelledMessages` runs in each pass (`RunDeps.client`, set by `./scheduled` when `paymentPhotos` is on). For each `cancelled` Payment whose head is `PaymentCancelled`, it edits each stored message of each Recipient: the caption becomes "CANCELLED, do not pay." plus the reason, and the Paid and Skip buttons are removed (`editMessageCaption` with an empty keyboard).
- `fee_disabled`: edit only. `organizer_void` and `organizer_withdrawn`: edit, and one short new text message to the Recipient (Outbox key `cancel-notice:<payment id>:<seq>:<chat id>`, sent by the text delivery of the same pass).
- The edit is done once for each cancel and Recipient (Outbox key `cancel-edit:<payment id>:<seq>:<chat id>`, `seq` of the `PaymentCancelled` event). A repeated run does nothing.
- A Payment with no stored message ID (sent before this change) gets no edit and no error. A failed edit (for example a Telegram 400 for an old or deleted message) is logged. The run continues and the cancel stays. The edit is not tried again.
- The texts are in the pl/en catalogs (`payment.cancelled.*`).

## Callback

- `handlePaymentCallback(deps, query)` handles a button press with the data `pay:<payment id>:paid` or `pay:<payment id>:skip`. It gives `false` for other data.
- Only a Recipient of the Child of the Fee can change the Payment. Another chat gets an error answer and the Payment stays as it is.
- The first press appends the decision event and then sets the status and `decidedBy` (the chat ID) in the projection (see Decision steps), answers the press, edits the caption with the new status and removes the buttons.
- A second press changes nothing and appends nothing. The chat gets the answer "already". A `seq` conflict gives the same answer.
- The texts come from the pl/en catalogs. A chat that is not a Recipient gets the default language of the Family.

## Entry files and Kody job

Each export has a typed input contract in `src/input-contracts.ts` (`INPUT_KEYS` lists the keys, one input type for each export). The JSDoc of the default function of each entry file states the same contract (`Input: none` or `Input: { ... }`), because Kody `search` shows only that JSDoc. `childId` is the UUID of a Child from the `./children` export of `@tomiwu/librus-watch`, never a child name. `./app` takes a `Request` and `./telegram-update` takes a Telegram update, so they have no key list (`OPEN_INPUT`). An unknown key gives `Unknown input key(s): <keys>. Permitted keys: <keys>.` (or `Permitted keys: none.`). A `childId` that is not in the config gives an error that says `childId` must be the UUID from `./children`. The error does not repeat the value. `tools/dev-checks/src/export-contracts.test.ts` fails when an entry has no contract, has an untyped `input: unknown`, or lists other keys than `INPUT_KEYS`.

- `runPaymentsWatch` runs the Payment engine with a `FeeSource`, then delivers the Outbox to the Recipients. It gives the failure texts.
- `./scheduled` (`src/entry/scheduled.ts`) is the job `scheduled-check`. It runs twice a day at 05:00 and 13:00 UTC (cron is in UTC), shortly after the ledger step of `activities-watch` (04:30 and 12:30 UTC). It takes no input and rejects when a step failed.
- `./configure` (`src/entry/configure.ts`) takes `{ supabaseUrl, familyId, credentialKey, dashboardReadJournal?, paymentPhotos?, remindersEnabled? }`. Only the owner calls it. `dashboardReadJournal` switches the Dashboard to the Journal (default `false`, the table).
- `./set-dashboard-read-journal` (`src/entry/set-dashboard-read-journal.ts`) takes `{ dashboardReadJournal: true | false }` and nothing else. It reads the stored deployment config, changes only that flag and saves the config again. The other stored fields (including `credentialKey`) stay byte-identical, and the owner does not pass the key. It fails and writes nothing when the config is not set or the input is wrong. It returns only the new value, for example `{ "dashboardReadJournal": true }`. Only the owner calls it through Kody (the same access as `./configure`).
- Only the entry files import the Kody runtime. The Kody credentials are the Key `SUPABASE_KEY` (a dedicated Supabase secret key, injected as the `apikey` header through `credential("supabase")`; the code sets no auth header) and the URL credential `telegram-bot` (photo uploads). The text delivery uses `TELEGRAM_BOT_TOKEN` through `@tomiwu/telegram`.

## Dashboard

- `./app` (`src/entry/app.ts`) is the Kody web app. `handleDashboard(request, deps, base)` serves it. The routes are `/login`, `/logout` and `/`.
- **Open it in Kody.** In the Kody UI, open the package `@tomiwu/payments-watch` (Kody id `payments-watch`) and open its **App**. Kody mounts the app under the package path (for example `/apps/payments-watch` on the host). A direct browser request to the hosted app URL without Kody answers HTTP 403 with "Open this package app from Kody".
- **Sign in.** Use the Dashboard **user** from the allowlist. After `bash tools/admin/rekey.sh` with `WITH_PAYMENTS=1`, that user is `PAYMENTS_DASHBOARD_USER` in `.env` on the owner's computer. The login token is `PAYMENTS_DASHBOARD_TOKEN` in the same file (never committed). Only the SHA-256 digest of the token is stored in Kody through `./configure`. The app never shows the token.
- Every page except the login needs a session. A request without a session, or with a user that is not on the allowlist, gets the login page and no data (no Payments and no QR preview). An empty allowlist lets no one in.
- The allowlist is in the deployment config, not in the code. `./configure` takes the optional `allowlist`: a list of `{ user, tokenDigest }`. `tokenDigest` is the SHA-256 of the login token in hex.
- Views: unpaid Payments, next due Payments (date, amount), paid Payments, and the spend per Child per month and per school year. `schoolYearOf` maps September to December of year N and January to June of year N+1 to "N/N+1". July and August are in no school year. The spend counts `paid` Payments only.
- The paid table is ordered by the time of the decision, newest first (no date last). It has three more columns: "Paid at" (`payments.decided_at`, local `YYYY-MM-DD HH:MM` in the Family time zone), "Marked by" and "Amount source" (`page` or `config`). `markedByOf` (`src/dashboard-data.ts`) maps `decided_by`: digits with an optional `-` is "Telegram" (the chat ID is never shown), `organizer:<service>` is "Auto (<service>)", any other text is "Dashboard (<user>)", null is "—".
- The texts come from the pl/en catalogs (`dashboard.*`) in the default language of the Family.
- Each `pending` Payment in the unpaid table has a QR preview (PNG, built at request time from the Fee and the Payment, same path as the Notifier) and a `Paid` and a `Skip` button. A button posts to `/payments/<payment id>/paid` or `/payments/<payment id>/skip`. The handler calls `decidePayment`, the same function as the Telegram callback, with the dashboard user as `decidedBy`. A request without a session changes nothing.
- The first press wins. A repeated press, or a press for an unknown Payment, changes nothing. Each press ends in a redirect to the overview. The session cookie is `SameSite=Lax`, so a form on another site cannot press a button.

## Telegram webhook

- The Kody webhook `telegram-update` (`./telegram-update`, `src/entry/telegram-update.ts`) receives the Telegram updates. It uses `responseMode` `ack` and `url-secret` verification.
- `routeTelegramUpdate` sends a `pay:` callback to `handlePaymentCallback`. The `callback_query` gives the id, the data, the chat ID, the message ID and the caption. A callback without a message changes nothing. Any other update is ignored and logged.
- The reply goes through `@tomiwu/telegram` with the secret `TELEGRAM_BOT_TOKEN`.
- The code does not register the webhook with Telegram. The owner calls `setWebhook` by hand with the webhook URL.

## Saved ledgers (#309)

`payments-watch` reads the Journal streams `ledger:<account id>` and `check:activities-watch:ledger:<account id>` that `activities-watch` writes (#288 ActiveNow, #290 Edusky and Mondo). It never logs in to an organizer, never fetches an organizer site and never reads the login secret names of an Account. A guard test (`src/no-organizer-login.test.ts`) fails when a source file does.

- **Freshness.** A ledger is fresh and valid only when the check head exists, `outcome` is `ok`, and `now - readAt` is at most `maxLedgerAgeHours` (26: the 20 hour cadence plus a margin of 6 hours). `activities-watch` runs about once a day for each Account, so this costs roughly 120 to 170 fetches a week in all, far below the 2500 fetches a week of the Kody free plan.
- **Could not check.** When the check head is missing, older than 26 hours, or has an outcome other than `ok` (`login_redirect`, `block`, `error`), the Account is `could_not_check`. Then: no Payment is made, no QR is sent, no pending Payment is cancelled, and each Recipient of the Child gets at most one notice a day (key `failure:ledger:<account id>:<day>:<chat id>`). It is never read as "nothing to pay". A notice is queued only for an Account that an enabled Fee uses, or when `remindersEnabled` is on.
- **Derived Fees.** `deriveFees(snapshots, accounts, realFees, today)` (`@automations/librus-data`) makes one Fee for each Account and charge title (id `ledger-<hash>`), with an amount for each month (the sum of the unpaid charges), `dueDay` from the earliest charge date, `notifyDay = max(1, dueDay - 7)` and `reminderDay = dueDay`. The transfer data (`recipientName`, `nip`, `account`, `paymentUrl`, `payuOnly`) comes from the snapshot. A charge that an enabled real Fee of the Account claims (`assignCharge`) gives no derived Fee: the real Fee makes the Payment with its own transfer data, so there is no duplicate. A month whose charges are all covered by payment rows in the snapshot gets a settled Payment (paid by `organizer:<service>`), with no prompt. A snapshot whose debt banner disagrees with the open charges derives nothing. The engine handles the current month only.
- **Balance-only ledgers (Mondo).** A snapshot with no entries and a negative `balance` gives one Fee for the current month (`ledger-balance-<hash>`, amount `abs(balance)`). It takes the transfer data and due day of a matching enabled real Fee of the Account. Without one, `dueDay` is null (no due date is invented; the Payment event has `day: null`) and `account` is empty, so the prompt is text with the balance. A changed balance gives `PaymentChanged` on the same stream (no second Payment and no second prompt). A balance of 0 or more settles a pending balance Payment.
- **Store with reminders off (#344).** The pass derives and stores Payments from the fresh saved ledgers whenever `dashboardReadJournal` is `true`, with `remindersEnabled` on or off. With `dashboardReadJournal: false`, it logs one `warn` line and derives nothing, because the `payments` table cannot hold a Payment without a `fees` row. A Payment that the organizer already shows as paid is stored as `paid`. `./stored-payments` shows the stored Payments.
- **`remindersEnabled` is the only switch for notifications.** It defaults to `false` (a safe default that the owner has not confirmed). Off or missing: no payment notification, reminder, ledger failure notice, page failure notice, fetch-cap notice, refund notice or cancellation notice is queued; the scheduled run makes no Telegram call (no send and no edit); and each payment entry that is already queued is retired (marked delivered, never sent, with no `notifiedAt` or `remindedAt`). The messages of the other watchers stay in the Outbox. A direct reply to a Paid or Skip press (`./telegram-update`) stays allowed.
- **Stages that were due while off.** The first notification and the reminder are two stages. A stage that is due while reminders are off, or that a later stage replaces, is recorded as `suppressed` in the Journal payload of the Payment (not as sent). It is never sent later. A stage that becomes due after reminders are turned on is sent once, only when the Payment is still `pending` and is of the current month. A Recipient gets at most one message for one Payment in one run: when both stages are due, only the reminder goes and the first notification is retired. A cancel that was seen while off writes its `cancel-edit:` marker, so no old edit and no old notice go out later.
- **One delivery owner.** `@automations/librus-data` has one classifier of the Outbox keys of payments-watch (`classifyOutboxKey`). `librus-watch` and `activities-watch` leave these entries in the Outbox; only `payments-watch` delivers them. New page failure and fetch-cap notices use the prefix `payments-notice:`. The classifier knows the legacy keys too: `payment:`, `failure:ledger:`, `fetch-cap:`, `refund-check:`, `cancel-notice:`, `cancel-edit:` and `failure:<fee id>`. It reads the Fees only when a `failure:<id>` entry is queued, to tell a Fee failure from a watcher failure. `src/payment-outbox.ts` is the only code that writes payment entries, and it accepts only the registered types (`PAYMENT_NOTICE_TYPES`). A test scans the production files and fails when an Outbox write or a Telegram call is not in the registry (`OUTBOX_PRODUCERS`, `TELEGRAM_SENDERS`).
- **One Fee list.** `listEffectiveFees(storage, familyId, options)` gives the real Fees, the derived Fees of the fresh ledgers, and a fallback Fee rebuilt from the Payment head for a Payment whose ledger row is gone (no account, so text only). The callback, the delivery, the Dashboard, `./payments-consistency` and the sent-journal use it. `./payments-consistency` leaves out the Payments of derived Fees: they exist in the Journal only.
- **Delivery.** A ZBP QR photo is sent only when `paymentPhotos` is on, the Fee has no `payuOnly`, the effective `account` is a valid NRB (26 digits, checksum), and, for an Account with a ledger, the check head is fresh. Else the Payment goes as a text message with Paid and Skip: organizer, Child, amount, and the due date only when it is known. A `paymentUrl` (the panel link of a PayU-only organizer such as ActiveNow) is added to the text. A missing or invalid NRB (for example Mondo without a Fee row) never throws. The text message is edited with `editMessageText` after a press, and `editMessageText` is the fallback of the cancel edit.
- **No-login Fee rows.** A Fee row with `accountId: null` (for example an organizer with no login, monthly `amounts`) cannot say whether it is paid. Its first Notification, reminder and caption use the neutral wording "Payment reminder ... Check if already paid." (`payment.scheduled.*`) and never claim "unpaid" or "overdue".

## The `./preview-payments` export

- **Input:** `{}`. Other keys are rejected. **Output:** `{ generatedAt, items, summary }`. Each item has `organizer`, `child`, `amount` (grosze, or null when the ledger could not be checked), `dueDate` (or null), `delivery` (`qr` or `text`), `status` and `reason` for `could_not_check`. `status` is `due` (the notify day came), `upcoming`, `scheduled_unverified` (a Fee row with no Account) or `could_not_check`. `summary` has the counts.
- **Reads:** the config, the Fees and the Journal heads of the ledgers. **Writes:** nothing. It never writes the Journal or the Outbox, and it sends no Telegram message. No organizer page is read.
- It is for the owner (request of 11.12.2026): look at the list before turning payments on.

## Rollout order (no circular wait)

Derived Payments need `dashboardReadJournal: true`. That flag must not wait for real dual-write Payments, because `fees` has no rows. The order is:

1. Merge and deploy #288, and apply `0020_journal_ledger_kind.sql`.
2. Merge and deploy #290 (Edusky and Mondo ledgers), the `exact_title` QR title change, the multipart `sendPhoto` change and #309.
3. Run `./payments-consistency` (0 differences on the empty `payments` table). Then the owner sets `dashboardReadJournal: true` with `./set-dashboard-read-journal`.
4. After `activities-watch` has written fresh `ledger:` heads, run `./preview-payments` and show the list to the owner.
5. Deploy `librus-watch`, `activities-watch` and `payments-watch` together (#344): the delivery owner of the payment entries changes in all three. With `remindersEnabled` off, the Payments are stored and nothing is sent.
6. After the owner approves the preview, set `remindersEnabled: true` and `paymentPhotos: true` with `./configure`, and apply `0019_payments_projection.sql`.

## Post-deploy smoke

- `./deploy-smoke` (`src/entry/deploy-smoke.ts`) is read-only. **Input:** optional `{ month? }` (`YYYY-MM`, same rules as `./stored-payments`). **Output:** `timezone`, `month`, `feeCount`, `enabledFeeCount`, `paymentHeadCount`, `childrenWithEnabledFee` (Child IDs only), `lastSavedAt`, `diagnosis` (codes: `no_fee_rows`, `all_fees_disabled`, `before_notify_day`, `no_amount_for_month`, `check_missing`), `scheduledConsecutiveFailures`, and `scheduledAlert` (`two_failures_in_a_row` when the last two `scheduled-check` runs failed). It prints no personal data and no secrets.
- `scheduled-smoke` (`kody.jobs`, cron `15 5,13 * * *` UTC) runs the smoke export after the daily pass. It rejects when `scheduledAlert` is set, so Kody can alert.
- Each `scheduled-check` run appends its result (`ok` or fail) in the package storage (`scheduled-check-outcomes`, at most ten rows).

## The `./stored-payments` export

- **Input:** `{ childId?, month? }`. `month` is `YYYY-MM`. It is the current month in the Family time zone by default, and at most 12 months back. Other keys are rejected.
- **Output:** `{ timezone, month, lastSavedAt, payments, fetches? }`. `payments` are the head states of the `payment:` streams of the month, ordered by `dueDay`. Each has `stream`, `seq`, `eventType`, `lastChanged`, `childId` (the Journal `child_id`), `feeId`, `organizer`, `month`, `dueDay` (1 to 28, or null when the ledger gives no due date), `status` (`pending`, `paid`, `skipped` or `cancelled`; a cancelled head also has `cancelReason` and `cancelledAt`), `amount` (grosze), `amountSource`, `notifiedAt`, `remindedAt`, `decidedAt` and `decidedBy`. A reader derives `overdue` from `status`, `month` and `dueDay`, and only for `pending`.
- `lastSavedAt` maps each Child ID to the time of the last `CheckCompleted` in `check:payments-watch:<childId>`, or `null` before the first check.
- It never returns a bank account, NIP, title, recipient or source URL.
- **Fetches:** the config, the payment heads and the check heads. This is 3 Supabase fetches. There is no organizer or Librus fetch.
- The Dashboard reads the `payments` table by default. Set `dashboardReadJournal: true` with `./set-dashboard-read-journal` (no key needed; `./configure` also takes it) at step 3 of the rollout order (see "Rollout order"): after `./payments-consistency` shows 0 differences, also when the `payments` table is empty. Then the Dashboard uses the same Journal heads as this export. Migration `0019_payments_projection.sql` makes the `payments` table read-only for the watcher; the engine writes the Journal only.

## Payments consistency

- **Switch the flag.** After a `./payments-consistency` run with 0 differences (an empty `payments` table is correct, do not wait for real payments), the owner calls `./set-dashboard-read-journal` with `{ dashboardReadJournal: true }`. To go back to the table, the owner calls it with `false`. The export changes no other field.
- `./payments-consistency` (`src/entry/payments-consistency.ts`) is read-only. **Input:** `{ month }` (`YYYY-MM`). **Output:** `ok`, counts, `differenceCount` and `lines` (counts and each difference: stream, Payment id, field; no amounts and no personal data). It compares the Journal payment heads with the `payments` table for one month (`comparePaymentsForMonth` of `@automations/librus-data`). The owner can use the same check with `admin payments-consistency --family <id> --month YYYY-MM`.
