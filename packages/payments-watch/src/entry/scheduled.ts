import { checkKeys, inputObject } from "@tomiwu/librus-watch";
import { INPUT_KEYS, type JobInput } from "../input-contracts.ts";
import { createTelegramNotifier } from "../notifier.ts";
import { prepareLedgerPass } from "../ledger-pass.ts";
import { createWebFeeSource } from "../page-source.ts";
import { runPaymentsWatch } from "../run.ts";
import { pushScheduledOutcome } from "../scheduled-outcomes.ts";
import { createTelegramClient, entryDeps, telegramMessenger } from "./common.ts";

/**
 * Runs one scheduled pass: the Payment engine and the delivery of the Outbox. It reads the config from
 * Supabase and the saved organizer ledgers of the Journal (it never logs in to an organizer).
 * Input: none. Any key is rejected.
 * With `paymentPhotos: true` in the deployment config, a Payment with a valid NRB goes out as a QR photo with Paid and
 * Skip. With `remindersEnabled: true` (and `dashboardReadJournal: true`) the Payments of the fresh ledgers are made,
 * and a Payment with no QR goes out as a text with Paid and Skip. Else the entries go out as plain text.
 * It rejects when the engine or the delivery failed.
 */
export default async function scheduled(input: JobInput = {}): Promise<{ ok: true }> {
  checkKeys(inputObject(input), INPUT_KEYS["./scheduled"]);
  const deps = await entryDeps();
  const telegramClient = createTelegramClient(deps.counter);
  const notifier = deps.paymentPhotos || deps.remindersEnabled ? createTelegramNotifier(telegramClient) : undefined;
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
      sendQr: deps.paymentPhotos,
      client: notifier ? telegramClient : undefined,
    });
    if (failures.length > 0) throw new Error(failures.join("; "));
    ok = true;
    return { ok: true };
  } finally {
    await pushScheduledOutcome(store, ok, now);
  }
}
