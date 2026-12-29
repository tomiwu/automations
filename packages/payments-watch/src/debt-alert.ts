/**
 * Debt alerts (#361). With `debtAlertsEnabled` on and `remindersEnabled` off, one Telegram text with Paid and Skip goes
 * out for each Payment that is a debt or overdue, at most once a day for each Recipient. This file has the one rule that
 * says which Payment qualifies, the text, and the Outbox key shape. The engine uses the rule when it queues an alert, and
 * the delivery uses it again before it sends.
 */
import type { Fee, Payment } from "@automations/librus-data";
import { t, type Child, type Recipient } from "@automations/shared";
import { dueDateOf, formatAmount } from "./payment-wording.ts";

/** What the rule needs: the date of today in the Family time zone, and the Accounts whose saved ledger is fresh. */
export interface DebtRule {
  /** `YYYY-MM-DD` in the Family time zone. */
  today: string;
  /** The Accounts whose check head is `ok` and at most 26 hours old. */
  freshAccountIds: ReadonlySet<string>;
}

const isBalanceFee = (fee: Fee): boolean => fee.id.startsWith("ledger-balance-");

/**
 * True when the Payment is a debt or overdue. All must be true: the status is `pending`; the Payment is of the current
 * month; the Fee has an Account whose ledger is fresh; and either the Fee is a balance Fee with no due date and an amount
 * above 0 (it counts as due now), or its due date is known and is before today. A due date of today or later is not
 * overdue. A Fee with no Account never qualifies: no system can say that it is unpaid.
 */
export function qualifiesForDebtAlert(payment: Payment, fee: Fee, rule: DebtRule): boolean {
  return isOpenThisMonth(payment, rule.today) && hasFreshAccount(fee, rule) && isDebtOrOverdue(payment, fee, rule.today);
}

const isOpenThisMonth = (payment: Payment, today: string): boolean => payment.status === "pending" && payment.month === today.slice(0, 7);

const hasFreshAccount = (fee: Fee, rule: DebtRule): boolean => fee.accountId !== null && rule.freshAccountIds.has(fee.accountId);

function isDebtOrOverdue(payment: Payment, fee: Fee, today: string): boolean {
  const due = dueDateOf(fee, payment.month);
  return due === "" ? isBalanceFee(fee) && payment.amount > 0 : due < today;
}

/** The text of a debt alert in the language of the Recipient. Without a due date it says that the organizer shows a debt. */
export function debtAlertText(recipient: Recipient, child: Child, fee: Fee, payment: Payment): string {
  const date = dueDateOf(fee, payment.month);
  return t(recipient.language, date === "" ? "payment.debt_alert_nodate" : "payment.debt_alert", {
    child: child.name,
    organizer: fee.organizer,
    month: payment.month,
    amount: formatAmount(payment.amount),
    date,
  });
}

/** `debt-alert:<payment id>:<day>:<chat id>`. The day is the local day of the alert, so one key is one alert in one day. */
export const DEBT_KEY = /^debt-alert:([^:]+):(\d{4}-\d{2}-\d{2}):([^:]+)$/;

export const isDebtAlertKey = (key: string): boolean => key.startsWith("debt-alert:");
