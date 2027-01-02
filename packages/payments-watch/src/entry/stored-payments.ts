import type { StoredPaymentsInput } from "../input-contracts.ts";
import { storedPaymentsExport } from "../stored-payments.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: the stored Payments of one month. It reads Supabase only, and the due-day rules of the package storage (no fetch). With a rule for the Service of a ledger Fee, a `pending` Payment of that Fee has the rule due day in `dueDay`; the other Payments keep the stored due day. A rule adds one Supabase fetch (the saved ledgers).
 * Input: { childId?: string, month?: string }. `childId` is the UUID of a Child from the ./children export of @tomiwu/librus-watch (not a child name). Without `childId` the result has the Payments of every Child.
 * `month` is `YYYY-MM` (default: the current month; at most 12 months back). Other keys are rejected.
 */
export default async function storedPayments(input: StoredPaymentsInput = {}) {
  return storedPaymentsExport(await entryDeps(), input);
}
