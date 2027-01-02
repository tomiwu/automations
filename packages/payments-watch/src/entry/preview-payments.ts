import type { NoInput } from "../input-contracts.ts";
import { previewPayments } from "../preview-payments.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only preview of the payments that the next pass would make from the saved organizer ledgers and the Fee rows.
 * It writes nothing to the Journal or the Outbox and sends no Telegram message. Returns
 * `{ generatedAt, items, summary }`. Each item has `organizer`, `child`, `amount` (grosze), `dueDate`, `delivery`
 * (`qr` or `text`), `status` (`due`, `upcoming`, `scheduled_unverified`, `could_not_check`) and `reason` when it applies.
 * Input: none. Any key is rejected.
 */
export default async function previewPaymentsExport(input: NoInput = {}) {
  const { storage, familyId, runtime, dueDayRules } = await entryDeps();
  return previewPayments({ storage, familyId, now: () => runtime.now(), dueDayRules }, input);
}
