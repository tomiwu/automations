import { checkKeys, inputObject } from "@tomiwu/librus-watch";
import { INPUT_KEYS, type JobInput } from "../input-contracts.ts";
import { createTelegramNotifier } from "../notifier.ts";
import { prepareLedgerPass } from "../ledger-pass.ts";
import { freshAccountIds } from "../ledger-view.ts";
import { createWebFeeSource } from "../page-source.ts";
import { runPaymentsWatch } from "../run.ts";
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
 * It rejects when the engine or the delivery failed.
 */
export default async function scheduled(input: JobInput = {}): Promise<{ ok: true }> {
  checkKeys(inputObject(input), INPUT_KEYS["./scheduled"]);
  const deps = await entryDeps();
  const telegramClient = createTelegramClient(deps.counter);
  const notifier = deps.remindersEnabled || deps.debtAlertsEnabled ? createTelegramNotifier(telegramClient) : undefined;
  const store = deps.counters!;
  const now = deps.runtime.now();
  let ok = false;
  try {
    const pass = await prepareLedgerPass({ ...deps, fallback: createWebFeeSource(deps) }).catch((error: unknown) => {
      throw new Error(`payments: ${error instanceof Error ? error.message : String(error)}`);
    });
    const failures = await runPaymentsWatch({
      ...deps,
      messenger: telegramMessenger,
      source: pass.source,
      derivedFees: pass.derivedFees,
      notifier,
      remindersEnabled: deps.remindersEnabled,
      debtAlertsEnabled: deps.debtAlertsEnabled,
      freshAccountIds: freshAccountIds(pass.states),
      sendQr: deps.paymentPhotos,
      client: deps.remindersEnabled ? telegramClient : undefined,
    });
    if (failures.length > 0) throw new Error(failures.join("; "));
    ok = true;
    return { ok: true };
  } finally {
    await pushScheduledOutcome(store, ok, now);
  }
}
