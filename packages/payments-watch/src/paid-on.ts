import { planPaymentPaidOn, type Fee, type JournalEvent } from "@automations/librus-data";
import type { FeeSource } from "./fee-source.ts";
import { changeHeads, type RenameContext } from "./rename-payments.ts";

/** How many months back a parent confirmation gets the ledger payment date. */
const PAID_ON_MONTHS = 12;

const monthIndex = (month: string): number => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7));

const isRecent = (head: JournalEvent, month: string): boolean => {
  const age = monthIndex(month) - monthIndex(String(head.payload.month));
  return age >= 0 && age < PAID_ON_MONTHS;
};

/**
 * Adds the ledger payment date to each Payment that a parent confirmed before the ledger showed it (one `PaymentChanged`
 * with `paidOn` and `organizerConfirmedAt`). It looks at the last 12 months, reads only the saved ledger (no organizer read)
 * and makes no new Payment. A repeated pass appends nothing, because the date is stored.
 */
export async function addLedgerPaymentDates(context: RenameContext & { month: string }, source: FeeSource, fees: readonly Fee[]): Promise<void> {
  const feeOf = new Map(fees.map((fee) => [fee.id, fee]));
  await changeHeads(context, async (head) => {
    const fee = feeOf.get(String(head.payload.feeId));
    if (!fee || !isRecent(head, context.month)) return null;
    return planPaymentPaidOn(head, source.paidOnFor?.(fee, String(head.payload.month)) ?? null, context.now);
  });
}
