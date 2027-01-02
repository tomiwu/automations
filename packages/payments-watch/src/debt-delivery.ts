/**
 * Delivers the debt alerts of the Outbox (#361) through the Notifier, as a text with Paid and Skip. It sends no QR photo.
 * Before it sends, it applies the rule again with the data of now: a Payment that is decided, of an earlier month, or no
 * longer a debt or overdue gets no alert, and its entry is retired. For one Payment and one Recipient only the entry of the
 * latest day is sent. A failed send holds back its chat and keeps the entry. It never writes the Journal: an alert is
 * not a Notification, so it is never recorded as sent.
 */
import { paymentsFromJournalHeads, type DueDayRule, type Fee, type OutboxEntry, type Payment, type StorageAdapter } from "@automations/librus-data";
import { localDate, type Config } from "@automations/shared";
import { DEBT_KEY, isDebtAlertKey, qualifiesForDebtAlert, type DebtRule } from "./debt-alert.ts";
import { listEffectiveFees } from "./effective-fees.ts";
import { DEFAULT_MAX_LEDGER_AGE_HOURS, freshAccountIds, loadLedgerStates } from "./ledger-view.ts";
import type { Notifier } from "./notifier.ts";

export interface DebtDeliveryDeps {
  storage: StorageAdapter;
  familyId: string;
  notifier: Notifier;
  log?: (message: string) => void;
  /** The Payments are in the Journal only. Then Payments and Fees come from the Journal and the saved ledgers. */
  journalPrimary?: boolean;
  /** The due-day rules (#381). A Payment that is not overdue by its rule due day gets no alert. */
  dueDayRules?: readonly DueDayRule[];
  now?: () => Date;
}

interface Lookup {
  config: Config;
  rule: DebtRule;
  payments: Map<string, Payment>;
  fees: Map<string, Fee>;
}

async function lookupOf(deps: DebtDeliveryDeps): Promise<Lookup> {
  const now = deps.now?.() ?? new Date();
  const journalPrimary = deps.journalPrimary ?? false;
  const heads = journalPrimary ? await deps.storage.listHeads(deps.familyId, { kinds: ["payment"] }) : [];
  const [config, table, fees] = await Promise.all([
    deps.storage.loadConfig(deps.familyId),
    deps.storage.listPayments(deps.familyId),
    listEffectiveFees(deps.storage, deps.familyId, { journalPrimary, heads, now, dueDayRules: deps.dueDayRules }),
  ]);
  const payments = journalPrimary ? paymentsFromJournalHeads(heads, fees, deps.familyId, table) : table;
  const states = await loadLedgerStates(deps.storage, deps.familyId, config, now, DEFAULT_MAX_LEDGER_AGE_HOURS);
  return {
    config,
    rule: { today: localDate(now, config.family.timezone), freshAccountIds: freshAccountIds(states) },
    payments: new Map(payments.map((payment) => [payment.id, payment])),
    fees: new Map(fees.map((fee) => [fee.id, fee])),
  };
}

const partsOf = (entry: OutboxEntry): { id: string; day: string } => {
  const [, id = "", day = ""] = DEBT_KEY.exec(entry.key) ?? [];
  return { id, day };
};

/** The entries of the latest day for each Payment and Recipient (send), and the older ones (retire). */
function latestDay(queue: readonly OutboxEntry[]): { send: OutboxEntry[]; retire: OutboxEntry[] } {
  const slotOf = (entry: OutboxEntry): string => `${partsOf(entry).id}:${entry.chatId}`;
  const newest = new Map<string, string>();
  for (const entry of queue) {
    const { day } = partsOf(entry);
    if ((newest.get(slotOf(entry)) ?? "") < day) newest.set(slotOf(entry), day);
  }
  const isLatest = (entry: OutboxEntry): boolean => newest.get(slotOf(entry)) === partsOf(entry).day;
  return { send: queue.filter(isLatest), retire: queue.filter((entry) => !isLatest(entry)) };
}

function paymentAndFee(lookup: Lookup, entry: OutboxEntry): { payment: Payment; fee: Fee } | undefined {
  const payment = lookup.payments.get(partsOf(entry).id);
  const fee = payment && lookup.fees.get(payment.feeId);
  return payment && fee ? { payment, fee } : undefined;
}

/** The data of an entry, or undefined when the Payment, the Fee, the Child or the Recipient is unknown. */
function targetOf(lookup: Lookup, entry: OutboxEntry) {
  const found = paymentAndFee(lookup, entry);
  const child = found && lookup.config.children.find((candidate) => candidate.id === found.fee.childId);
  const recipient = lookup.config.recipients.find((candidate) => candidate.telegram_chat_id === entry.chatId);
  return found && child && recipient ? { ...found, child, recipient } : undefined;
}

/** Sends one alert. Returns false, and sends nothing, when the Payment no longer qualifies. */
async function sendOne(deps: DebtDeliveryDeps, lookup: Lookup, entry: OutboxEntry): Promise<boolean> {
  const target = targetOf(lookup, entry);
  if (!target || !qualifiesForDebtAlert(target.payment, target.fee, lookup.rule)) return false;
  await deps.notifier.sendPayment(target.recipient, { child: target.child, fee: target.fee, payment: target.payment, debt: true }, null);
  return true;
}

interface Outcome {
  /** The keys to mark delivered: sent and dropped. */
  done: string[];
  sent: number;
  failures: unknown[];
}

/** Sends the entries one by one. A failed send holds back the other entries of its chat and keeps the entry. */
async function sendAll(deps: DebtDeliveryDeps, lookup: Lookup, queue: readonly OutboxEntry[], outcome: Outcome): Promise<void> {
  const blocked = new Set<string>();
  for (const entry of queue) {
    if (blocked.has(entry.chatId)) continue;
    try {
      if (await sendOne(deps, lookup, entry)) outcome.sent += 1;
      outcome.done.push(entry.key);
    } catch (error) {
      blocked.add(entry.chatId);
      outcome.failures.push(error);
    }
  }
}

/** Sends the queued debt alerts. Returns the first failure, after all chats are tried. */
export async function deliverDebtAlerts(deps: DebtDeliveryDeps): Promise<{ failure?: unknown }> {
  const all = (await deps.storage.pendingNotifications(deps.familyId)).filter((entry) => isDebtAlertKey(entry.key));
  if (all.length === 0) return {};
  const lookup = await lookupOf(deps);
  const { send, retire } = latestDay(all);
  const outcome: Outcome = { done: retire.map((entry) => entry.key), sent: 0, failures: [] };
  try {
    await sendAll(deps, lookup, send, outcome);
  } finally {
    await deps.storage.markDeliveredMany(outcome.done);
  }
  deps.log?.(`debt alerts: queued=${all.length} sent=${outcome.sent} dropped=${outcome.done.length - outcome.sent} failed=${outcome.failures.length}`);
  return outcome.failures.length > 0 ? { failure: outcome.failures[0] } : {};
}
