import {
  checkCompletedForPayments,
  paymentIdForStream,
  paymentStream,
  paymentsFromJournalHeads,
  planPaymentCancelled,
  planPaymentDue,
  planPaymentReappeared,
  suppressedStages,
  type Fee,
  type JournalEvent,
  type NewJournalEvent,
  type Payment,
  type PaymentNoticeType,
  type PaymentStage,
  type StorageAdapter,
} from "@automations/librus-data";
import { localDate, t, type Child, type Config, type Recipient } from "@automations/shared";
import { decidePayment } from "./decision.ts";
import { withFallbackFees } from "./effective-fees.ts";
import { addLedgerPaymentDates } from "./paid-on.ts";
import { createPaymentOutbox, type PaymentOutbox } from "./payment-outbox.ts";
import { debtAlertText, qualifiesForDebtAlert, type DebtRule } from "./debt-alert.ts";
import { dueDateOf, formatAmount, textKeyOf } from "./payment-wording.ts";
import { renameStoredPayments } from "./rename-payments.ts";
import type { FeeAmount, FeeSource } from "./fee-source.ts";
import { advanceCounters, loadCounters, saveCounters, type CancelDue, type CounterStep, type CounterStore, type Watched } from "./organizer-cancel.ts";

/** What one run of the Payment engine needs. */
export interface PaymentRun {
  familyId: string;
  storage: StorageAdapter;
  source: FeeSource;
  now: Date;
  /** Where the counters of the Organizer cancel are kept. Without it, no Payment is cancelled for an Organizer page. */
  counters?: CounterStore;
  /** When true, the watcher writes the Journal only (the `payments` table is read-only). */
  journalPrimary?: boolean;
  /** Fees that `deriveFees` made from fresh saved ledgers. They are handled like real Fees. Used only with `journalPrimary`. */
  derivedFees?: readonly Fee[];
  /**
   * The only switch for payment notifications (deployment config `remindersEnabled`). Off or missing: the run stores the
   * Payments and queues nothing, and each stage that is due is recorded as suppressed in the Journal.
   */
  remindersEnabled?: boolean;
  /**
   * With `remindersEnabled` off: queue one debt alert a day for each Payment that is a debt or overdue (deployment config
   * `debtAlertsEnabled`). Off or missing: no alert. It has no effect when `remindersEnabled` is on.
   */
  debtAlertsEnabled?: boolean;
  /** The Accounts whose saved ledger is fresh. Without it, no Payment qualifies for a debt alert. */
  freshAccountIds?: ReadonlySet<string>;
}

interface RunContext {
  storage: StorageAdapter;
  outbox: PaymentOutbox;
  config: Config;
  journalPrimary: boolean;
  day: number;
  month: string;
  /** The heads of the `payment:` streams of the Family, read once. */
  heads: Map<string, JournalEvent>;
  /** The Journal events of this pass. They are appended in one call at the end. */
  events: NewJournalEvent[];
  /** The Payments of the Family at the start of the pass (for the cancel of a disabled Fee and of an Organizer page). */
  payments: Payment[];
  /** The good page readings of this pass, for the Organizer cancel. */
  watched: Watched[];
  /** Fees of the current month that the Organizer already settled (ActiveNow ledger). */
  settled: Fee[];
  /** The debt alert rule. Null when debt alerts are off, or when reminders are on (they cover all Payments). */
  debt: DebtRule | null;
  now: Date;
}

function notificationText(recipient: Recipient, kind: "new" | "reminder", child: Child, fee: Fee, payment: Payment): string {
  return t(recipient.language, textKeyOf(fee, kind), {
    child: child.name,
    organizer: fee.organizer,
    month: payment.month,
    amount: formatAmount(payment.amount),
    date: dueDateOf(fee, payment.month),
  });
}

/** Queues one entry for each Recipient of the Child of the Fee. `parts` are the key parts before the chat ID. */
async function queueForRecipients(
  context: RunContext,
  fee: Fee,
  payment: Payment,
  type: PaymentNoticeType,
  parts: readonly string[],
  textOf: (recipient: Recipient, child: Child) => string,
): Promise<void> {
  const child = context.config.children.find((candidate) => candidate.id === fee.childId);
  if (!child) return;
  for (const recipient of context.config.recipients.filter((r) => r.child_ids.includes(fee.childId))) {
    await context.outbox.enqueue(type, [...parts, recipient.telegram_chat_id], {
      familyId: payment.familyId,
      chatId: recipient.telegram_chat_id,
      text: textOf(recipient, child),
    });
  }
}

function queue(context: RunContext, fee: Fee, payment: Payment, kind: "new" | "reminder"): Promise<void> {
  const type = kind === "reminder" ? "payment-reminder" : "payment";
  return queueForRecipients(context, fee, payment, type, [payment.id], (recipient, child) => notificationText(recipient, kind, child, fee, payment));
}

function isDue(context: RunContext, fee: Fee): boolean {
  return fee.enabled && context.day >= fee.notifyDay;
}

/** The stages that a Payment queues in this pass, and the stages that it records as suppressed. */
interface Stages {
  queue: readonly PaymentStage[];
  suppress: readonly PaymentStage[];
}

const NO_STAGES: Stages = { queue: [], suppress: [] };

/** The stages that are due now and are neither sent nor suppressed. */
function openStages(context: RunContext, fee: Fee, state: Payment): PaymentStage[] {
  const done = new Set<PaymentStage>(state.suppressed);
  if (state.notifiedAt) done.add("notified");
  if (state.remindedAt) done.add("reminded");
  const due: PaymentStage[] = context.day >= fee.reminderDay ? ["notified", "reminded"] : ["notified"];
  return due.filter((stage) => !done.has(stage));
}

/**
 * Reminders off: no stage is queued, each open stage is suppressed. Reminders on: only the latest open stage is queued,
 * and an earlier open stage is retired (suppressed), so a Recipient gets one message for one Payment in one run.
 */
function planStages(context: RunContext, open: readonly PaymentStage[]): Stages {
  if (!context.outbox.enabled) return { queue: [], suppress: open };
  return { queue: open.slice(-1), suppress: open.slice(0, -1) };
}

/** One debt alert for each Recipient of the Child, when the Payment is a debt or overdue. The key has the local day, so a repeated run in one day queues nothing. */
async function queueDebtAlert(context: RunContext, fee: Fee, payment: Payment): Promise<void> {
  if (!context.debt || !qualifiesForDebtAlert(payment, fee, context.debt)) return;
  await queueForRecipients(context, fee, payment, "debt-alert", [payment.id, context.debt.today], (recipient, child) => debtAlertText(recipient, child, fee, payment));
}

async function notifyPayment(context: RunContext, fee: Fee, payment: Payment, stages: Stages): Promise<void> {
  if (payment.status !== "pending") return;
  await queueDebtAlert(context, fee, payment);
  for (const stage of stages.queue) await queue(context, fee, payment, stage === "reminded" ? "reminder" : "new");
}

const dateOf = (value: unknown): Date | null => (typeof value === "string" ? new Date(value) : null);

/** The state to journal: the amount that was found, the sent times and suppressed stages that the head or the row has. */
function journalState(stored: Payment, found: FeeAmount, head: JournalEvent | undefined, suppress: readonly PaymentStage[]): Payment {
  const suppressed = [...new Set([...suppressedStages(head?.payload.suppressed), ...suppress])];
  return {
    ...stored,
    amount: found.amount,
    amountSource: found.source,
    notifiedAt: dateOf(head?.payload.notifiedAt) ?? stored.notifiedAt,
    remindedAt: dateOf(head?.payload.remindedAt) ?? stored.remindedAt,
    suppressed,
  };
}

/**
 * Plans the Journal event of a pending Payment and sets the projection to the amount that was found.
 * Returns the Payment as the Notifications must show it.
 */
async function syncPendingAmount(context: RunContext, stored: Payment, next: Payment): Promise<Payment> {
  if (next.amount === stored.amount && next.amountSource === stored.amountSource) return stored;
  if (!context.journalPrimary) await context.storage.updatePendingAmount(stored.id, next.amount, next.amountSource);
  return { ...stored, amount: next.amount, amountSource: next.amountSource };
}

/** The stages of a pending Payment in this pass. A Payment that the Organizer settled gets none. */
function stagesFor(context: RunContext, fee: Fee, stored: Payment, found: FeeAmount, settled: boolean): Stages {
  if (settled) return NO_STAGES;
  const head = context.heads.get(paymentStream(fee.childId, fee.id, stored.month));
  return planStages(context, openStages(context, fee, journalState(stored, found, head, [])));
}

async function journalPayment(context: RunContext, fee: Fee, stored: Payment, found: FeeAmount, stages: Stages): Promise<Payment> {
  if (stored.status !== "pending") return stored;
  const head = context.heads.get(paymentStream(fee.childId, fee.id, stored.month));
  const next = journalState(stored, found, head, stages.suppress);
  const event = await planPaymentDue(head, fee, next);
  if (event) context.events.push(event);
  return syncPendingAmount(context, stored, next);
}

/** The head to cancel: the stored head, or a `PaymentDue` (appended first) for a Payment made before the Journal. */
async function cancelBase(context: RunContext, fee: Fee, payment: Payment): Promise<JournalEvent | undefined> {
  const head = context.heads.get(paymentStream(fee.childId, fee.id, payment.month));
  if (head) return head;
  const due = await planPaymentDue(undefined, fee, payment);
  if (due) context.events.push(due);
  return due ? { ...due, recordedAt: context.now } : undefined;
}

/**
 * A Fee that an admin disabled while the Payment of the current month is pending gets one `PaymentCancelled`
 * with `fee_disabled` (payments contract v0.2, PC5: one pass is enough). Paid, skipped and cancelled stay.
 */
async function cancelDisabled(context: RunContext, fee: Fee): Promise<void> {
  const payment = context.payments.find((p) => p.feeId === fee.id && p.month === context.month && p.status === "pending");
  if (!payment) return;
  const base = await cancelBase(context, fee, payment);
  const event = base && (await planPaymentCancelled(base, "fee_disabled", context.now));
  if (!event) return;
  context.events.push(event);
  if (!context.journalPrimary) await context.storage.cancelPendingPayment(payment.id);
}

/** Keeps the page reading of a Fee that already has a Payment this month. A new Payment has nothing to cancel. */
function watch(context: RunContext, source: FeeSource, fee: Fee): void {
  const observation = source.observationFor?.(fee, context.month);
  const payment = context.payments.find((p) => p.feeId === fee.id && p.month === context.month);
  if (observation && payment) context.watched.push({ fee, payment, observation });
}

/** The newest event of the stream: an event of this pass, else the stored head, else a `PaymentDue` (appended first). */
async function latestBase(context: RunContext, fee: Fee, payment: Payment): Promise<JournalEvent | undefined> {
  const stream = paymentStream(fee.childId, fee.id, payment.month);
  const planned = context.events.findLast((event) => event.stream === stream);
  return planned ? { ...planned, recordedAt: context.now } : cancelBase(context, fee, payment);
}

async function cancelOrganizer(context: RunContext, { watched, reason, evidence }: CancelDue): Promise<void> {
  const { fee, payment } = watched;
  const base = await latestBase(context, fee, payment);
  const event = base && (await planPaymentCancelled(base, reason, context.now, evidence));
  if (!event) return;
  context.events.push(event);
  if (!context.journalPrimary) await context.storage.cancelPendingPayment(payment.id);
}

/**
 * A `paid` Payment that the Organizer no longer lists (PC2): no Journal event and no status change. The projection gets the
 * refund-check flag, and each Recipient of the Child gets one notice. Only the first setting of the flag queues the notices.
 */
async function flagRefund(context: RunContext, { watched }: CancelDue): Promise<void> {
  const { fee, payment } = watched;
  if (context.journalPrimary) return;
  if (!(await context.storage.flagRefundCheck(payment.id, context.now))) return;
  const child = context.config.children.find((candidate) => candidate.id === fee.childId);
  for (const recipient of context.config.recipients.filter((r) => r.child_ids.includes(fee.childId))) {
    await context.outbox.enqueue("refund-check", [payment.id, recipient.telegram_chat_id], {
      familyId: payment.familyId,
      chatId: recipient.telegram_chat_id,
      text: t(recipient.language, "payment.refund_check.notice", { child: child?.name ?? "", organizer: fee.organizer, month: payment.month }),
    });
  }
}

/** A cancelled Payment whose charge is listed again gets a new `PaymentDue` and is `pending` again (R1 to R3). */
async function reappear(context: RunContext, { fee, payment }: Watched): Promise<void> {
  const head = context.heads.get(paymentStream(fee.childId, fee.id, payment.month));
  const event = head && (await planPaymentReappeared(head));
  if (!event) return;
  context.events.push(event);
  if (!context.journalPrimary) await context.storage.reopenCancelledPayment(payment.id);
}

/** A paid Payment gets the refund-check flag. A pending Payment is cancelled. */
async function actOnDue(context: RunContext, item: CancelDue): Promise<void> {
  if (item.watched.payment.status === "paid") await flagRefund(context, item);
  else await cancelOrganizer(context, item);
}

async function planOrganizer(context: RunContext, step: CounterStep): Promise<void> {
  for (const item of step.due) await actOnDue(context, item);
  for (const item of step.listed) await reappear(context, item);
}

const nothing = async (): Promise<void> => undefined;

/**
 * Moves the counters by the readings of this successful pass and plans the cancels and the re-appearances.
 * Returns the step that saves the counters. It must run after the append, so a failed append counts nothing.
 */
async function applyOrganizer(context: RunContext, store: CounterStore | undefined): Promise<() => Promise<void>> {
  if (!store || context.watched.length === 0) return nothing;
  const stored = await loadCounters(store);
  const step = advanceCounters(stored, context.watched, context.month);
  await planOrganizer(context, step);
  return JSON.stringify(step.counters) === JSON.stringify(stored) ? nothing : async () => void (await saveCounters(store, step.counters));
}

async function prepareDueFee(context: RunContext, fee: Fee): Promise<boolean> {
  if (!fee.enabled) {
    await cancelDisabled(context, fee);
    return false;
  }
  return isDue(context, fee);
}

function draftPayment(context: RunContext, fee: Fee, found: FeeAmount): Payment {
  return {
    id: paymentIdForStream(paymentStream(fee.childId, fee.id, context.month)),
    familyId: fee.familyId,
    feeId: fee.id,
    month: context.month,
    amount: found.amount,
    amountSource: found.source,
    status: "pending",
    notifiedAt: null,
    remindedAt: null,
    decidedAt: null,
    decidedBy: null,
    refundCheckAt: null,
    createdAt: context.now,
  };
}

async function storedForDue(context: RunContext, fee: Fee, found: FeeAmount, existing: Payment | undefined): Promise<Payment> {
  if (existing) return existing;
  if (context.journalPrimary) return draftPayment(context, fee, found);
  return context.storage.upsertPayment({
    familyId: fee.familyId,
    feeId: fee.id,
    month: context.month,
    amount: found.amount,
    amountSource: found.source,
  });
}

function keepContextPayment(context: RunContext, fee: Fee, payment: Payment): void {
  const index = context.payments.findIndex((item) => item.feeId === fee.id && item.month === context.month);
  if (index >= 0) context.payments[index] = payment;
  else context.payments.push(payment);
}

async function applyDuePayment(context: RunContext, fee: Fee, found: FeeAmount, settled: boolean): Promise<void> {
  const existing = context.payments.find((item) => item.feeId === fee.id && item.month === context.month);
  if (existing && existing.status !== "pending") return;
  const stored = await storedForDue(context, fee, found, existing);
  const stages = stagesFor(context, fee, stored, found, settled);
  const payment = await journalPayment(context, fee, stored, found, stages);
  keepContextPayment(context, fee, payment);
  if (settled) context.settled.push(fee);
  else await notifyPayment(context, fee, payment, stages);
}

/** A Fee with no amount that the ledger shows as settled (for example a balance of 0): a pending Payment is settled, nothing new is made. */
function settleExisting(context: RunContext, fee: Fee): void {
  const existing = context.payments.find((item) => item.feeId === fee.id && item.month === context.month);
  if (existing?.status === "pending") context.settled.push(fee);
}

async function handleFee(context: RunContext, source: FeeSource, fee: Fee): Promise<void> {
  if (!(await prepareDueFee(context, fee))) return;
  const found = await source.amountFor(fee, context.month);
  watch(context, source, fee);
  await applyFound(context, fee, found, (await source.settledFor?.(fee, context.month)) ?? false);
}

/** An amount above 0 makes or updates the Payment. No amount, but a settled ledger, settles the pending Payment. */
async function applyFound(context: RunContext, fee: Fee, found: FeeAmount | undefined, settled: boolean): Promise<void> {
  if (found && found.amount > 0) await applyDuePayment(context, fee, found, settled);
  else if (settled) settleExisting(context, fee);
}

const checkStream = (childId: string): string => `check:payments-watch:${childId}`;

/** One `CheckCompleted` for each Child that has an enabled Fee. */
async function checkEvents(run: PaymentRun, fees: readonly Fee[]): Promise<NewJournalEvent[]> {
  const childIds = [...new Set(fees.filter((fee) => fee.enabled).map((fee) => fee.childId))];
  if (childIds.length === 0) return [];
  const heads = await run.storage.listHeads(run.familyId, { streams: childIds.map(checkStream) });
  return Promise.all(
    childIds.map((childId) =>
      checkCompletedForPayments(run.familyId, childId, run.now, heads.find((head) => head.stream === checkStream(childId))),
    ),
  );
}

async function markFeeSettled(context: RunContext, run: PaymentRun, fee: Fee, payment: Payment): Promise<void> {
  await decidePayment({
    storage: run.storage,
    familyId: run.familyId,
    payment,
    fee,
    decision: "paid",
    decidedBy: `organizer:${run.source.serviceOf?.(fee) ?? "activenow"}`,
    confirmationSource: "organizer_ledger",
    paidOn: run.source.paidOnFor?.(fee, context.month) ?? null,
    at: context.now,
    journalPrimary: context.journalPrimary,
  });
}

async function markSettled(context: RunContext, run: PaymentRun): Promise<void> {
  if (context.settled.length === 0) return;
  const payments = context.journalPrimary ? context.payments : await run.storage.listPayments(run.familyId);
  for (const fee of context.settled) {
    const payment = payments.find((item) => item.feeId === fee.id && item.month === context.month);
    if (payment?.status === "pending") await markFeeSettled(context, run, fee, payment);
  }
}

async function handleFees(context: RunContext, run: PaymentRun, fees: readonly Fee[]): Promise<void> {
  let failed = true;
  let persist = nothing;
  try {
    for (const fee of fees) await handleFee(context, run.source, fee);
    persist = await applyOrganizer(context, run.counters);
    failed = false;
  } finally {
    const checks = failed ? [] : await checkEvents(run, fees);
    const events = [...context.events, ...checks];
    if (events.length > 0) await run.storage.appendEvents(events);
  }
  if (!failed) await markSettled(context, run);
  await persist();
}

/** The rule for the debt alerts of this pass, or null: they work only with `debtAlertsEnabled` on and `remindersEnabled` off. */
const debtRuleOf = (run: PaymentRun, today: string): DebtRule | null =>
  run.debtAlertsEnabled && !run.remindersEnabled ? { today, freshAccountIds: run.freshAccountIds ?? new Set() } : null;

/** The derived Fees count only when the Journal is primary: the `payments` table cannot hold their Payments. */
const derivedOf = (run: PaymentRun): readonly Fee[] => (run.journalPrimary ? (run.derivedFees ?? []) : []);

/**
 * Makes the Payments of the current month (in the Family time zone) and queues their Notifications.
 * A Payment is made on `notifyDay` or later, one time only. A `pending` Payment gets one Notification
 * for each Recipient of the Child, and one reminder on `reminderDay` or later. The Outbox keys make a
 * repeated run send nothing twice. A `paid`, `skipped` or `cancelled` Payment gets nothing. A disabled Fee with a
 * pending Payment in the current month gets `PaymentCancelled` (`fee_disabled`) and the status `cancelled`. An Organizer
 * page that lists the charge as void, or does not list it, or shows the Child as withdrawn, gives a candidate cancel.
 * After `CANCEL_AFTER` successful passes in a row with the same candidate, the pending Payment gets `PaymentCancelled`
 * (`organizer_void` or `organizer_withdrawn`). A paid Payment with the same candidate gets only the refund-check flag and one notice for each Recipient (no event, the status stays `paid`). A listed charge resets the count, and brings back a cancelled Payment with `PaymentDue`.
 * The pass also writes the Journal: `PaymentDue` or `PaymentChanged` for a pending Payment, and one
 * `CheckCompleted` for each Child with an enabled Fee when the pass did not fail. All events go in one append.
 */
export async function runPayments(run: PaymentRun): Promise<void> {
  const config = await run.storage.loadConfig(run.familyId);
  const today = localDate(run.now, config.family.timezone);
  const journalPrimary = run.journalPrimary ?? false;
  const fees = [...(await run.storage.listFees(run.familyId)), ...derivedOf(run)];
  const heads = await run.storage.listHeads(run.familyId, { kinds: ["payment"] });
  const needPayments = journalPrimary || fees.some((fee) => !fee.enabled || (run.counters && fee.sourceUrl));
  const tablePayments = needPayments ? await run.storage.listPayments(run.familyId) : [];
  const payments = journalPrimary ? paymentsFromJournalHeads(heads, withFallbackFees(fees, heads), run.familyId, tablePayments) : tablePayments;
  const context: RunContext = {
    storage: run.storage,
    outbox: createPaymentOutbox(run.storage, run.remindersEnabled, run.debtAlertsEnabled),
    config,
    journalPrimary,
    day: Number(today.slice(8)),
    month: today.slice(0, 7),
    heads: new Map(heads.map((head) => [head.stream, head])),
    events: [],
    payments,
    watched: [],
    settled: [],
    debt: debtRuleOf(run, today),
    now: run.now,
  };
  await renameStoredPayments(context, derivedOf(run));
  await addLedgerPaymentDates(context, run.source, fees);
  await handleFees(context, run, fees);
}
