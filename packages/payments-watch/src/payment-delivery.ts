/**
 * Delivers the Payment Notifications of the Outbox (keys `payment:<id>:<chat>` and `payment:<id>:<chat>:reminder`)
 * through the Notifier: a QR photo with a caption and the buttons Paid and Skip. The reminder uses the same path,
 * and its caption starts with the reminder marker. The QR is built at send time from the Fee and the current
 * amount of the Payment. It is never read from the Journal or from `./stored-payments`.
 */
import { paymentsFromJournalHeads, type DueDayRule, type Fee, type OutboxEntry, type Payment, type StorageAdapter } from "@automations/librus-data";
import { localDate, type Child, type Config, type Recipient } from "@automations/shared";
import { isDebtAlertKey } from "./debt-alert.ts";
import { listEffectiveFees } from "./effective-fees.ts";
import { loadLedgerStates, DEFAULT_MAX_LEDGER_AGE_HOURS } from "./ledger-view.ts";
import type { Notifier } from "./notifier.ts";
import { buildPaymentZbpQr, canBuildQr } from "./payment-qr.ts";
import { PAYMENT_KEY } from "./sent-journal.ts";
import type { ZbpQr } from "./zbp.ts";
import { isValidNrb } from "./zbp.ts";

export interface PaymentDeliveryDeps {
  storage: StorageAdapter;
  familyId: string;
  notifier: Notifier;
  log?: (message: string) => void;
  /** Send a QR photo when the rules allow it (deployment config `paymentPhotos`). Default true. When false, every entry goes as text with the buttons. */
  sendQr?: boolean;
  /** The Payments are in the Journal only. Then Payments and Fees come from the Journal and the saved ledgers. */
  journalPrimary?: boolean;
  /** The due-day rules (#381). They set the due day of the Fees in the text and the caption. */
  dueDayRules?: readonly DueDayRule[];
  now?: () => Date;
  maxLedgerAgeHours?: number;
}

/** True for an Outbox key of a Payment Notification. */
export const isPaymentKey = (key: string): boolean => PAYMENT_KEY.test(key);

interface Target {
  entry: OutboxEntry;
  reminder: boolean;
  payment?: Payment;
  fee?: Fee;
  child?: Child;
  recipient?: Recipient;
}

interface Lookup {
  config: Config;
  /** The current month (`YYYY-MM`) in the Family time zone. */
  month: string;
  payments: Map<string, Payment>;
  fees: Map<string, Fee>;
  /** Accounts of a saved ledger that is not fresh and valid. A Fee of such an Account never gets a QR. */
  unchecked: Set<string>;
}

function targetOf(entry: OutboxEntry, lookup: Lookup): Target {
  const [, id = "", reminder] = PAYMENT_KEY.exec(entry.key) ?? [];
  const payment = lookup.payments.get(id);
  const fee = payment && lookup.fees.get(payment.feeId);
  const child = fee && lookup.config.children.find((candidate) => candidate.id === fee.childId);
  const recipient = lookup.config.recipients.find((candidate) => candidate.telegram_chat_id === entry.chatId);
  return { entry, reminder: Boolean(reminder), payment, fee, child, recipient };
}

/** Why an entry is not sent: no data, a decided Payment, or a Notification that went out already. */
function isComplete(target: Target): target is Required<Target> {
  return Boolean(target.payment && target.fee && target.child && target.recipient);
}

function sentAlready(target: Required<Target>): string | undefined {
  const at = target.reminder ? target.payment.remindedAt : target.payment.notifiedAt;
  if (!at) return undefined;
  return target.reminder ? "reminder sent already" : "notification sent already";
}

/** Why a Payment gets no message now: decided, of an earlier month, or the stage is suppressed. */
function staleReason({ payment, reminder }: Required<Target>, month: string): string | undefined {
  if (payment.status !== "pending") return `payment is ${payment.status}`;
  if (payment.month !== month) return "payment is of an earlier month";
  return payment.suppressed?.includes(reminder ? "reminded" : "notified") ? "stage is suppressed" : undefined;
}

function dropReason(target: Target, month: string): string | undefined {
  if (!isComplete(target)) return "unknown payment, fee, child or recipient";
  return staleReason(target, month) ?? sentAlready(target);
}

/**
 * The QR code of a Payment, or null when the Payment goes as text: QR photos are off, the organizer takes online payment
 * only, the NRB is missing or not valid, the saved ledger of the Account is not fresh, or the QR cannot be built.
 */
function qrAllowed(deps: PaymentDeliveryDeps, lookup: Lookup, fee: Fee): boolean {
  const stale = fee.accountId !== null && lookup.unchecked.has(fee.accountId);
  return deps.sendQr !== false && canBuildQr(fee) && !stale;
}

async function qrOf(deps: PaymentDeliveryDeps, lookup: Lookup, target: Required<Target>): Promise<ZbpQr | null> {
  const { fee, payment } = target;
  if (!qrAllowed(deps, lookup, fee)) return null;
  try {
    return await buildPaymentZbpQr(fee, target.child.name, payment);
  } catch (error) {
    deps.log?.(`payment photo: no QR for ${payment.id} (${error instanceof Error ? error.message : String(error)})`);
    return null;
  }
}

async function send(deps: PaymentDeliveryDeps, lookup: Lookup, target: Required<Target>): Promise<void> {
  const { fee, payment } = target;
  const qr = await qrOf(deps, lookup, target);
  const messageId = await deps.notifier.sendPayment(target.recipient, { child: target.child, fee, payment, reminder: target.reminder }, qr);
  if (typeof messageId === "number") await storeMessageId(deps, target.entry.key, messageId);
}

/** Keeps the message ID for the later edit of a cancel. A failed write is logged: the message is sent already. */
async function storeMessageId(deps: PaymentDeliveryDeps, key: string, messageId: number): Promise<void> {
  try {
    await deps.storage.recordMessageId(key, messageId);
  } catch (error) {
    deps.log?.(`payment photo: message id of ${key} not stored (${error instanceof Error ? error.message : String(error)})`);
  }
}

interface PhotoRun {
  sent: string[];
  dropped: string[];
  failures: unknown[];
  blocked: Set<string>;
}

async function tryTarget(deps: PaymentDeliveryDeps, lookup: Lookup, target: Target, run: PhotoRun): Promise<void> {
  const reason = dropReason(target, lookup.month);
  if (reason) {
    deps.log?.(`payment photo: skip ${target.entry.key.split(":")[1]} (${reason})`);
    run.dropped.push(target.entry.key);
    return;
  }
  try {
    await send(deps, lookup, target as Required<Target>);
    run.sent.push(target.entry.key);
  } catch (error) {
    run.blocked.add(target.entry.chatId);
    run.failures.push(error);
  }
}

/** The Accounts of the Fees whose saved ledger is not fresh. It reads the Journal only when a Fee has a bank account and an Account. */
async function uncheckedAccounts(deps: PaymentDeliveryDeps, config: Config, fees: readonly Fee[]): Promise<Set<string>> {
  const ids = new Set(fees.filter((fee) => fee.accountId !== null && isValidNrb(fee.account)).map((fee) => fee.accountId));
  if (deps.sendQr === false || ids.size === 0) return new Set();
  const accounts = config.accounts.filter((account) => ids.has(account.id));
  const states = await loadLedgerStates(deps.storage, deps.familyId, { ...config, accounts }, deps.now?.() ?? new Date(), deps.maxLedgerAgeHours ?? DEFAULT_MAX_LEDGER_AGE_HOURS);
  return new Set(states.filter((state) => !state.fresh).map((state) => state.account.id));
}

async function lookupOf(deps: PaymentDeliveryDeps): Promise<Lookup> {
  const journalPrimary = deps.journalPrimary ?? false;
  const heads = journalPrimary ? await deps.storage.listHeads(deps.familyId, { kinds: ["payment"] }) : [];
  const [config, table, fees] = await Promise.all([
    deps.storage.loadConfig(deps.familyId),
    deps.storage.listPayments(deps.familyId),
    listEffectiveFees(deps.storage, deps.familyId, { journalPrimary, heads, now: deps.now?.(), dueDayRules: deps.dueDayRules }),
  ]);
  const payments = journalPrimary ? paymentsFromJournalHeads(heads, fees, deps.familyId, table) : table;
  return {
    config,
    month: localDate(deps.now?.() ?? new Date(), config.family.timezone).slice(0, 7),
    payments: new Map(payments.map((p) => [p.id, p])),
    fees: new Map(fees.map((f) => [f.id, f])),
    unchecked: await uncheckedAccounts(deps, config, fees),
  };
}

const slotOf = (entry: OutboxEntry): string => `${PAYMENT_KEY.exec(entry.key)?.[1]}:${entry.chatId}`;

/** One message for one Payment and Recipient in one run: the reminder, else the first Notification. The other entries retire. */
export function latestOnly(queue: readonly OutboxEntry[]): { send: OutboxEntry[]; retire: OutboxEntry[] } {
  const reminders = new Set(queue.filter((entry) => PAYMENT_KEY.exec(entry.key)?.[2]).map(slotOf));
  const retired = (entry: OutboxEntry): boolean => !PAYMENT_KEY.exec(entry.key)?.[2] && reminders.has(slotOf(entry));
  return { send: queue.filter((entry) => !retired(entry)), retire: queue.filter(retired) };
}

/**
 * Sends each queued Payment Notification as a QR photo. A decided Payment, a Payment of an earlier month, a suppressed stage,
 * or a Notification whose time is set already, is not sent: its entry is marked delivered (retired).
 * A Notification that a later reminder of the same Payment and Recipient replaces is retired too. A failed send holds back its chat and keeps the entry.
 * Returns the keys that were sent (for `recordSent`) and the first failure, after all chats are tried.
 */
export async function deliverPaymentPhotos(deps: PaymentDeliveryDeps): Promise<{ sent: string[]; failure?: unknown }> {
  const all = (await deps.storage.pendingNotifications(deps.familyId)).filter((entry) => isPaymentKey(entry.key));
  if (all.length === 0) return { sent: [] };
  const lookup = await lookupOf(deps);
  const { send: queue, retire } = latestOnly(all);
  const run: PhotoRun = { sent: [], dropped: retire.map((entry) => entry.key), failures: [], blocked: new Set() };
  try {
    for (const entry of queue) {
      if (!run.blocked.has(entry.chatId)) await tryTarget(deps, lookup, targetOf(entry, lookup), run);
    }
  } finally {
    await deps.storage.markDeliveredMany([...run.sent, ...run.dropped]);
  }
  deps.log?.(`payment photos: queued=${all.length} sent=${run.sent.length} skipped=${run.dropped.length} failed=${run.failures.length}`);
  return run.failures.length > 0 ? { sent: run.sent, failure: run.failures[0] } : { sent: run.sent };
}

/** The storage for the text delivery: it does not see the Payment entries and the debt alerts, so they are never sent as plain text. */
export function withoutPaymentEntries(storage: StorageAdapter): StorageAdapter {
  return {
    ...storage,
    pendingNotifications: async (familyId) => (await storage.pendingNotifications(familyId)).filter((entry) => !isPaymentKey(entry.key) && !isDebtAlertKey(entry.key)),
  };
}
