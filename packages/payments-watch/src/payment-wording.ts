import { isDerivedFeeId, type Fee } from "@automations/librus-data";
import type { MessageKey } from "@automations/shared";

/**
 * How a Notification talks about a Fee. `verified`: a saved organizer ledger or an organizer page shows the charge, so
 * "not paid yet" is true. `nodate`: the same, but the ledger gives no due date. `scheduled`: a Fee row with no Account
 * (no login). No system can say whether it is paid, so the text never claims "unpaid" or "overdue".
 */
export type Wording = "verified" | "nodate" | "scheduled";

export function wordingOf(fee: Fee): Wording {
  if (fee.accountId === null && !isDerivedFeeId(fee.id)) return "scheduled";
  return fee.dueDay === null ? "nodate" : "verified";
}

const pad = (value: number): string => String(value).padStart(2, "0");

/** Formats grosze as a decimal amount, for example 15050 gives "150.50". */
export function formatAmount(grosze: number): string {
  return `${Math.trunc(grosze / 100)}.${pad(grosze % 100)}`;
}

/** The due date `YYYY-MM-DD` of a Payment, or an empty text when the Fee has no due day. */
export const dueDateOf = (fee: Pick<Fee, "dueDay">, month: string): string => (fee.dueDay === null ? "" : `${month}-${String(fee.dueDay).padStart(2, "0")}`);

const TEXT: Record<Wording, { new: MessageKey; reminder: MessageKey }> = {
  verified: { new: "payment.new", reminder: "payment.reminder" },
  nodate: { new: "payment.new_nodate", reminder: "payment.reminder_nodate" },
  scheduled: { new: "payment.scheduled.new", reminder: "payment.scheduled.reminder" },
};

const CAPTION: Record<Wording, MessageKey> = {
  verified: "payment.caption",
  nodate: "payment.caption_nodate",
  scheduled: "payment.scheduled.caption",
};

export const textKeyOf = (fee: Fee, kind: "new" | "reminder"): MessageKey => TEXT[wordingOf(fee)][kind];
export const captionKeyOf = (fee: Fee): MessageKey => CAPTION[wordingOf(fee)];
export const reminderMarkerKeyOf = (fee: Fee): MessageKey =>
  wordingOf(fee) === "scheduled" ? "payment.scheduled.reminder_marker" : "payment.reminder_marker";
