import { isDerivedFeeId, paymentIdForStream, type DueDayRule, type Fee, type JournalEvent } from "@automations/librus-data";
import { localDate, UNKNOWN_CHILD_MESSAGE, type Config, type FetchCount } from "@automations/shared";
import type { KodyStorage } from "@automations/shared/kody";
import { checkKeys, inputObject, withFetches, type ExportDeps } from "@tomiwu/librus-watch";
import { deriveNamedFees } from "./display-name.ts";
import { dueDateOf } from "./payment-wording.ts";
import { dueDayOverrides } from "./due-day-rules.ts";
import { createConfigFeeSource, type FeeSource } from "./fee-source.ts";
import { INPUT_KEYS } from "./input-contracts.ts";
import { createLedgerFeeSource } from "./ledger-fee-source.ts";
import { DEFAULT_MAX_LEDGER_AGE_HOURS, freshSnapshots, loadLedgerStates, type LedgerState } from "./ledger-view.ts";
import { buildQrTitle } from "./qr-title.ts";
import { qrEligibility, type PaymentMethod, type QrEligibility, type QrEligibilityInput, type QrUnavailableReason } from "./qr-eligibility.ts";
import { savedAt } from "./stored-payments.ts";
import { indexProfiles, NO_TRANSFER, resolveProfile, type ProfileEntry, type TransferPlan } from "./transfer-profile-qr.ts";
import { loadTransferProfiles } from "./transfer-profiles.ts";

const MONTHS_BACK = 12;
const HOUR_MS = 3_600_000;
const QR_VALID_HOURS = 6;

export interface PaymentQrItem {
  paymentId: string;
  childId: string;
  organizer: string;
  month: string;
  /** `YYYY-MM-DD`, or null when the ledger gives no due date. */
  dueDate: string | null;
  /** Grosze, or null when it is not known. */
  amount: number | null;
  currency: "PLN";
  status: "pending";
  method: PaymentMethod;
  /** The ZBP text for the QR code, or null. It is built for this request and never stored. */
  qrPayload: string | null;
  qrUnavailableReason: QrUnavailableReason | null;
  /** ISO time until which the QR is right, or null when there is no QR. */
  qrValidUntil: string | null;
}

export interface PaymentQrExport {
  version: 1;
  generatedAt: string;
  /** True when a ledger of a requested Child is not fresh and valid: the list can miss Payments, and a Payment of that ledger has no QR. */
  partial: boolean;
  /** The time of the last saved payments check of each requested Child, or null. */
  lastSavedAt: Record<string, string | null>;
  timezone: string;
  payments: PaymentQrItem[];
}

interface Context {
  config: Config;
  now: Date;
  fees: Map<string, Fee>;
  states: readonly LedgerState[];
  source: FeeSource;
  maxAgeHours: number;
  /** The private transfer profiles by ledger Account ID (#363). */
  profiles: ReadonlyMap<string, ProfileEntry>;
  /** The rule due day of each derived Fee ID (#381). */
  dueDays: ReadonlyMap<string, number>;
}

export interface PaymentQrDeps extends ExportDeps {
  maxLedgerAgeHours?: number;
  /** The package storage that holds the private transfer profiles. Without it no profile is used. */
  profileStorage?: Pick<KodyStorage, "get">;
  /** The due-day rules of the package storage (#381). Without a rule, the due date is the day of the head. */
  dueDayRules?: readonly DueDayRule[];
}

const isIdList = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every((id) => typeof id === "string");

function childIdsOf(value: unknown, known: readonly string[]): string[] {
  if (value === undefined) return [...known];
  if (!isIdList(value)) throw new Error("childIds must be a list of child UUIDs, with at least one.");
  if (value.some((id) => !known.includes(id))) throw new Error(UNKNOWN_CHILD_MESSAGE);
  return [...new Set(value)];
}

/** The `YYYY-MM` month that is 12 months before the month of `today`. */
function firstMonth(today: string): string {
  const index = Number(today.slice(0, 4)) * 12 + Number(today.slice(5, 7)) - 1 - MONTHS_BACK;
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}`;
}

function methodOf(fee: Fee | undefined): PaymentMethod {
  if (!fee) return "unknown";
  if (fee.payuOnly === true) return "online";
  return fee.account.trim() === "" || fee.recipientName.trim() === "" ? "unknown" : "bank_transfer";
}

/** The ledger Account of a Fee, when the saved ledger of a ledger Service owns it. */
const stateOf = (context: Context, fee: Fee): LedgerState | undefined =>
  fee.accountId === null ? undefined : context.states.find((state) => state.account.id === fee.accountId);

/** True when the fresh ledger still shows the stored amount as unpaid for the month. */
async function supportsAmount(context: Context, fee: Fee, month: string, amount: number | null): Promise<boolean> {
  const found = await context.source.amountFor(fee, month);
  if (found === undefined || found.amount !== amount) return false;
  return !(await context.source.settledFor?.(fee, month));
}

interface LedgerCheck {
  ok: boolean;
  /** The end of the ledger freshness, when the Payment has a ledger. */
  freshUntil: number | null;
}

async function ledgerCheck(context: Context, fee: Fee | undefined, month: string, amount: number | null, feeId: string): Promise<LedgerCheck> {
  if (!fee) return { ok: !isDerivedFeeId(feeId), freshUntil: null };
  const state = stateOf(context, fee);
  if (!state) return { ok: true, freshUntil: null };
  if (!state.fresh || state.readAt === undefined) return { ok: false, freshUntil: null };
  const freshUntil = new Date(state.readAt).getTime() + context.maxAgeHours * HOUR_MS;
  return { ok: await supportsAmount(context, fee, month, amount), freshUntil };
}

const amountOf = (value: unknown): number | null => (typeof value === "number" && Number.isSafeInteger(value) ? value : null);

const text = (value: unknown): string => (typeof value === "string" ? value : "");

function validUntil(context: Context, freshUntil: number | null): string {
  const limit = context.now.getTime() + QR_VALID_HOURS * HOUR_MS;
  return new Date(freshUntil === null ? limit : Math.min(limit, freshUntil)).toISOString();
}

const childNameOf = (context: Context, head: JournalEvent): string => context.config.children.find((child) => child.id === head.childId)?.name ?? "";

/** The transfer data of the Fee, with the title that the Notifier uses. Empty when the Fee is not known. */
function transferOf(context: Context, fee: Fee | undefined, head: JournalEvent, month: string): QrEligibilityInput["transfer"] {
  if (!fee) return NO_TRANSFER;
  const title = buildQrTitle({ payerId: fee.payerId, childName: childNameOf(context, head), month, feeTitle: fee.title, exactTitle: fee.exactTitle });
  return { nip: fee.nip ?? "", nrb: fee.account, recipient: fee.recipientName, title };
}

/** The profile of the ledger Account of a derived Fee (a real Fee keeps its own transfer data). */
function profileOf(context: Context, fee: Fee | undefined): ProfileEntry | undefined {
  return fee && isDerivedFeeId(fee.id) && fee.accountId !== null ? context.profiles.get(fee.accountId) : undefined;
}

/** The method and the transfer data: from the private profile when the Account has one, else from the Fee. */
function planOf(context: Context, fee: Fee | undefined, head: JournalEvent, month: string): TransferPlan {
  const profile = profileOf(context, fee);
  if (profile !== undefined) return resolveProfile(profile, { childName: childNameOf(context, head), month });
  return { method: methodOf(fee), transfer: transferOf(context, fee, head, month) };
}

/** The QR fields of an item. Every head here is pending, so the reason is never `not_pending`. */
function qrFieldsOf(context: Context, result: QrEligibility, freshUntil: number | null): Pick<PaymentQrItem, "qrPayload" | "qrUnavailableReason" | "qrValidUntil"> {
  if ("qr" in result) return { qrPayload: result.qr, qrUnavailableReason: null, qrValidUntil: validUntil(context, freshUntil) };
  return { qrPayload: null, qrUnavailableReason: result.reason as QrUnavailableReason, qrValidUntil: null };
}

/** The due date of a pending Payment: the rule day when its Fee has a rule, else the day of the head. */
function dueDateOfHead(context: Context, head: JournalEvent, feeId: string): string | null {
  const dueDay = context.dueDays.get(feeId);
  return dueDay === undefined ? head.day : dueDateOf({ dueDay }, text(head.payload.month));
}

async function itemOf(context: Context, head: JournalEvent): Promise<PaymentQrItem> {
  const payload = head.payload;
  const feeId = text(payload.feeId);
  const month = text(payload.month);
  const fee = context.fees.get(feeId);
  const amount = amountOf(payload.amount);
  const { method, transfer, blocked } = planOf(context, fee, head, month);
  const ledger = await ledgerCheck(context, fee, month, amount, feeId);
  const result = qrEligibility({ status: "pending", method, amount, ledgerOk: ledger.ok, transfer, blocked });
  return {
    paymentId: paymentIdForStream(head.stream), childId: head.childId, organizer: text(payload.organizer), month,
    dueDate: dueDateOfHead(context, head, feeId), amount, currency: "PLN", status: "pending", method, ...qrFieldsOf(context, result, ledger.freshUntil),
  };
}

const NO_DATE = "9999-99-99";

const byDue = (a: PaymentQrItem, b: PaymentQrItem): number =>
  (a.dueDate ?? NO_DATE).localeCompare(b.dueDate ?? NO_DATE) || a.paymentId.localeCompare(b.paymentId);

const isWanted = (head: JournalEvent, scope: readonly string[], window: { from: string; to: string }): boolean => {
  const month = text(head.payload.month);
  return head.payload.status === "pending" && scope.includes(head.childId) && month >= window.from && month <= window.to;
};

function contextOf(parts: Omit<Context, "fees" | "source" | "dueDays"> & { realFees: readonly Fee[]; today: string; rules: readonly DueDayRule[] }): Context {
  const derived = deriveNamedFees(freshSnapshots(parts.states), parts.config, parts.realFees, parts.today, parts.rules);
  const fees = new Map<string, Fee>([...parts.realFees, ...derived].map((fee) => [fee.id, fee]));
  const source = createLedgerFeeSource({ states: parts.states, derived, realFees: parts.realFees, today: parts.today, fallback: createConfigFeeSource() });
  return { config: parts.config, now: parts.now, fees, states: parts.states, source, maxAgeHours: parts.maxAgeHours, profiles: parts.profiles, dueDays: dueDayOverrides(parts.states, parts.rules) };
}

/**
 * Read-only export: the pending Payments of the current month and the 12 months before it, each with a ZBP QR text
 * when the rules allow it (`qrEligibility`). The QR text is built for this request from the Fee data; the Journal never
 * stores it. It reads Supabase only: the config, the Fees, the payment heads, the check heads and the ledger heads
 * (5 fetches, whatever the number of Payments and Children). It reads the private transfer profiles from the package
 * storage (no fetch). A derived Fee uses the profile of its ledger Account when there is one (#363). With a due-day rule
 * (#381), `dueDate` of a Payment of that ledger Service is the rule day of its month. It writes nothing
 * and sends no message. It logs no QR text, NRB or recipient.
 */
export async function paymentQrExport(deps: PaymentQrDeps, input: unknown = {}): Promise<PaymentQrExport & { fetches?: FetchCount }> {
  const object = inputObject(input);
  checkKeys(object, INPUT_KEYS["./payment-qr"]);
  const config = await deps.storage.loadConfig(deps.familyId);
  const scope = childIdsOf(object.childIds, config.children.map((child) => child.id));
  const now = deps.runtime.now();
  const today = localDate(now, config.family.timezone);
  const realFees = await deps.storage.listFees(deps.familyId);
  const heads = await deps.storage.listHeads(deps.familyId, { kinds: ["payment"] });
  const checks = await deps.storage.listHeads(deps.familyId, { streams: scope.map((id) => `check:payments-watch:${id}`) });
  const maxAgeHours = deps.maxLedgerAgeHours ?? DEFAULT_MAX_LEDGER_AGE_HOURS;
  const states = await loadLedgerStates(deps.storage, deps.familyId, config, now, maxAgeHours);
  const profiles = deps.profileStorage ? indexProfiles(await loadTransferProfiles(deps.profileStorage)) : new Map<string, ProfileEntry>();
  const context = contextOf({ config, realFees, states, now, today, maxAgeHours, profiles, rules: deps.dueDayRules ?? [] });
  const wanted = heads.filter((head) => isWanted(head, scope, { from: firstMonth(today), to: today.slice(0, 7) }));
  const payments = (await Promise.all(wanted.map((head) => itemOf(context, head)))).sort(byDue);
  const partial = states.some((state) => !state.fresh && scope.includes(state.account.child_id));
  return withFetches(deps, { version: 1, generatedAt: now.toISOString(), partial, lastSavedAt: savedAt(scope, checks), timezone: config.family.timezone, payments });
}
