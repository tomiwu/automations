import { planPaymentPaidOn, type Fee, type JournalEvent, type NewJournalEvent } from "@automations/librus-data";
import type { FeeSource } from "./fee-source.ts";

/** How many months back a parent confirmation gets the ledger payment date. */
export const PAID_ON_MONTHS = 12;

/** The part of a pass that the paid-on step changes. */
export interface PaidOnContext {
  /** The heads of the `payment:` streams. A changed head replaces the old one. */
  heads: Map<string, JournalEvent>;
  /** The Journal events of the pass. */
  events: NewJournalEvent[];
  /** The month of the pass, `YYYY-MM`. */
  month: string;
  now: Date;
}

const monthIndex = (month: string): number => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7));

const isRecent = (head: JournalEvent, month: string): boolean => {
  const age = monthIndex(month) - monthIndex(String(head.payload.month));
  return age >= 0 && age < PAID_ON_MONTHS;
};

/** The `PaymentChanged` for a head, or null when the head needs none. */
function eventFor(context: PaidOnContext, source: FeeSource, fee: Fee | undefined, head: JournalEvent): Promise<NewJournalEvent | null> {
  if (!fee || head.payload.status !== "paid" || !isRecent(head, context.month)) return Promise.resolve(null);
  return planPaymentPaidOn(head, source.paidOnFor?.(fee, String(head.payload.month)) ?? null, context.now);
}

/**
 * Adds the ledger payment date to each Payment that a parent confirmed before the ledger showed it (one `PaymentChanged`
 * with `paidOn` and `organizerConfirmedAt`). It looks at the last 12 months, reads only the saved ledger (no organizer read)
 * and makes no new Payment. A repeated pass appends nothing, because the date is stored.
 */
export async function addLedgerPaymentDates(context: PaidOnContext, source: FeeSource, fees: readonly Fee[]): Promise<void> {
  const feeOf = new Map(fees.map((fee) => [fee.id, fee]));
  for (const head of [...context.heads.values()]) {
    const event = await eventFor(context, source, feeOf.get(String(head.payload.feeId)), head);
    if (!event) continue;
    context.events.push(event);
    context.heads.set(head.stream, { ...event, recordedAt: context.now });
  }
}
