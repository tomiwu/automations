import { formatPartialSummary, scheduledResult, type ScheduledResult } from "@automations/shared";
import { checkKeys, inputObject } from "@tomiwu/librus-watch";
import { INPUT_KEYS, type JobInput } from "../input-contracts.ts";
import { createTelegramNotifier } from "../notifier.ts";
import { prepareLedgerPass } from "../ledger-pass.ts";
import { freshAccountIds } from "../ledger-view.ts";
import { createWebFeeSource } from "../page-source.ts";
import { runPaymentsWatch } from "../run.ts";
import { partialFailuresOf } from "../scheduled-partial.ts";
import { pushScheduledOutcome } from "../scheduled-outcomes.ts";
import { createTelegramClient, entryDeps, telegramMessenger } from "./common.ts";

/**
 * Runs one scheduled pass: the Payment engine and the delivery of the Outbox. It reads the config from
 * Supabase and the saved organizer ledgers of the Journal (it never logs in to an organizer).
 * Input: none. Any key is rejected.
 * With `dashboardReadJournal: true` the run stores the Payments of the fresh ledgers, with
 * `remindersEnabled` on or off. `remindersEnabled` is the only switch for notifications. Off or missing: the run queues
 * nothing, retires the queued payment entries and makes no Telegram call; the messages of the other watchers stay in the
 * Outbox. On: a Payment goes out with Paid and Skip, as a QR photo when `paymentPhotos` is true and the Payment has a
 * valid NRB, else as a text. With `debtAlertsEnabled` on and `remindersEnabled` off, the run sends only the debt alerts:
 * one text with Paid and Skip a day for each Payment that is a debt or overdue, and no photo.
 * It does not reject for a partial failure. A ledger that is not fresh ("could not check"), or a failed step of the pass or
 * the delivery, gives `{ ok: false, partialFailures: [{ part, service, outcome }] }` (service names and codes only), logs one
 * `error` line with the counts, and records the run as failed for `scheduled-smoke`. `{ ok: true }` means that every ledger was
 * fresh and every step succeeded. It rejects only for a fault that stops the pass (for example the ledger read).
 */
export default async function scheduled(input: JobInput = {}): Promise<ScheduledResult> {
  checkKeys(inputObject(input), INPUT_KEYS["./scheduled"]);
  const deps = await entryDeps();
  const telegramClient = createTelegramClient(deps.counter);
  const notifier = deps.remindersEnabled || deps.debtAlertsEnabled ? createTelegramNotifier(telegramClient) : undefined;
  const store = deps.counters!;
  const { dueDayRules } = deps;
  const now = deps.runtime.now();
  let ok = false;
  try {
    const pass = await prepareLedgerPass({ ...deps, dueDayRules, fallback: createWebFeeSource(deps) }).catch((error: unknown) => {
      throw new Error(`payments: ${error instanceof Error ? error.message : String(error)}`);
    });
    const failures = await runPaymentsWatch({
      ...deps,
      messenger: telegramMessenger,
      source: pass.source,
      derivedFees: pass.derivedFees,
      dueDayRules,
      notifier,
      remindersEnabled: deps.remindersEnabled,
      debtAlertsEnabled: deps.debtAlertsEnabled,
      freshAccountIds: freshAccountIds(pass.states),
      sendQr: deps.paymentPhotos,
      client: deps.remindersEnabled ? telegramClient : undefined,
    });
    const partialFailures = partialFailuresOf(pass.states, failures);
    if (partialFailures.length > 0) deps.runtime.log("error", formatPartialSummary(partialFailures, pass.states.length));
    ok = partialFailures.length === 0;
    return scheduledResult(partialFailures);
  } finally {
    await pushScheduledOutcome(store, ok, now);
  }
}
