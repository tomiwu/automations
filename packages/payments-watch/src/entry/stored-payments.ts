import type { StoredPaymentsInput } from "../input-contracts.ts";
import { storedPaymentsExport } from "../stored-payments.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: the stored Payments of one month. It reads Supabase only.
 * Input: { childId?: string, month?: string }. `childId` is the UUID of a Child from the ./children export of @tomiwu/librus-watch (not a child name). Without `childId` the result has the Payments of every Child.
 * `month` is `YYYY-MM` (default: the current month; at most 12 months back). Other keys are rejected.
 */
export default async function storedPayments(input: StoredPaymentsInput = {}) {
  return storedPaymentsExport(await entryDeps(), input);
}
