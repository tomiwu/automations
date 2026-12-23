import { deriveFees, coverCharges, type DerivedFee, type Fee, type StorageAdapter } from "@automations/librus-data";
import { localDate, type Config } from "@automations/shared";
import { checkKeys, inputObject } from "@tomiwu/librus-watch";
import { createConfigFeeSource, type FeeSource } from "./fee-source.ts";
import { createLedgerFeeSource } from "./ledger-fee-source.ts";
import { DEFAULT_MAX_LEDGER_AGE_HOURS, freshSnapshots, loadLedgerStates, type LedgerState } from "./ledger-view.ts";
import { canBuildQr } from "./payment-qr.ts";
import { dueDateOf } from "./payment-wording.ts";

export type PreviewStatus = "due" | "upcoming" | "scheduled_unverified" | "could_not_check";

export interface PreviewItem {
  organizer: string;
  child: string;
  /** Grosze. Null when the ledger could not be checked. */
  amount: number | null;
  /** `YYYY-MM-DD`, or null when the organizer gives no due date. It is never invented. */
  dueDate: string | null;
  delivery: "qr" | "text";
  status: PreviewStatus;
  /** Why the ledger could not be checked (`missing`, `stale`, `login_redirect`, `block`, `error`). */
  reason?: string;
}

export interface PreviewSummary {
  total: number;
  due: number;
  upcoming: number;
  scheduled_unverified: number;
  could_not_check: number;
  qr: number;
  text: number;
}

export interface PaymentsPreview {
  generatedAt: string;
  items: PreviewItem[];
  summary: PreviewSummary;
}

export interface PreviewDeps {
  storage: StorageAdapter;
  familyId: string;
  now: () => Date;
  maxLedgerAgeHours?: number;
}

interface Context {
  config: Config;
  month: string;
  day: number;
  today: string;
  states: LedgerState[];
  realFees: Fee[];
}

const childName = (context: Context, childId: string): string => context.config.children.find((child) => child.id === childId)?.name ?? "";

const statusOf = (context: Context, fee: Fee, month: string): PreviewStatus =>
  month === context.month && context.day >= fee.notifyDay ? "due" : "upcoming";

const dueOf = (fee: Fee, month: string): string | null => dueDateOf(fee, month) || null;

function uncheckedItems(context: Context): PreviewItem[] {
  return context.states
    .filter((state) => !state.fresh)
    .map((state) => ({
      organizer: state.account.service,
      child: childName(context, state.account.child_id),
      amount: null,
      dueDate: null,
      delivery: "text",
      status: "could_not_check",
      reason: state.reason,
    }));
}

function derivedItems(context: Context, derived: readonly DerivedFee[]): PreviewItem[] {
  return derived.flatMap((fee) =>
    Object.entries(fee.amounts)
      .filter(([month, amount]) => month >= context.month && amount > 0 && !fee.settledMonths.includes(month))
      .map(([month, amount]) => ({
        organizer: fee.organizer,
        child: childName(context, fee.childId),
        amount,
        dueDate: dueOf(fee, month),
        delivery: canBuildQr(fee) ? ("qr" as const) : ("text" as const),
        status: statusOf(context, fee, month),
      })),
  );
}

/** Real Fees with no Account: a scheduled amount that no system can check. No organizer page is read here. */
function scheduledItems(context: Context): PreviewItem[] {
  return context.realFees
    .filter((fee) => fee.enabled && fee.accountId === null)
    .flatMap((fee) => Object.keys(fee.amounts).filter((month) => month >= context.month && fee.amounts[month]! > 0).map((month) => scheduledItem(context, fee, month)));
}

const scheduledItem = (context: Context, fee: Fee, month: string): PreviewItem => ({
  organizer: fee.organizer,
  child: childName(context, fee.childId),
  amount: fee.amounts[month]!,
  dueDate: dueOf(fee, month),
  delivery: canBuildQr(fee) ? "qr" : "text",
  status: "scheduled_unverified",
});

const itemOf = (context: Context, fee: Fee, month: string, amount: number): PreviewItem => ({
  organizer: fee.organizer,
  child: childName(context, fee.childId),
  amount,
  dueDate: dueOf(fee, month),
  delivery: canBuildQr(fee) ? "qr" : "text",
  status: statusOf(context, fee, month),
});

async function monthItem(context: Context, source: FeeSource, fee: Fee, month: string): Promise<PreviewItem | undefined> {
  const found = await source.amountFor(fee, month);
  if (!found || found.amount <= 0 || (await source.settledFor?.(fee, month))) return undefined;
  return itemOf(context, fee, month, found.amount);
}

async function monthItems(context: Context, source: FeeSource, fee: Fee, months: readonly string[]): Promise<PreviewItem[]> {
  const items = await Promise.all(months.map((month) => monthItem(context, source, fee, month)));
  return items.filter((item): item is PreviewItem => item !== undefined);
}

/** Real Fees with an Account: the amount comes from the fresh saved ledger. A ledger that is not fresh gives `could_not_check` elsewhere. */
async function accountFeeItems(context: Context, derived: readonly DerivedFee[]): Promise<PreviewItem[]> {
  const source = createLedgerFeeSource({ states: context.states, derived, realFees: context.realFees, today: context.today, fallback: createConfigFeeSource() });
  const items: PreviewItem[] = [];
  for (const fee of context.realFees.filter((item) => item.enabled && item.accountId !== null)) {
    const state = context.states.find((candidate) => candidate.account.id === fee.accountId);
    if (state?.fresh) items.push(...(await monthItems(context, source, fee, monthsOf(state, context.month))));
  }
  return items;
}

/** The months of the charges of a snapshot, from the current month on. */
function monthsOf(state: LedgerState, current: string): string[] {
  const entries = state.snapshot?.entries ?? [];
  const months = coverCharges(entries, `${current}-01`).map((item) => item.entry.date.slice(0, 7));
  return [...new Set(months)].filter((month) => month >= current);
}

const byDue = (a: PreviewItem, b: PreviewItem): number =>
  (a.dueDate ?? "9999").localeCompare(b.dueDate ?? "9999") || a.child.localeCompare(b.child) || a.organizer.localeCompare(b.organizer);

export function summaryOf(items: readonly PreviewItem[]): PreviewSummary {
  const count = (test: (item: PreviewItem) => boolean): number => items.filter(test).length;
  return {
    total: items.length,
    due: count((item) => item.status === "due"),
    upcoming: count((item) => item.status === "upcoming"),
    scheduled_unverified: count((item) => item.status === "scheduled_unverified"),
    could_not_check: count((item) => item.status === "could_not_check"),
    qr: count((item) => item.delivery === "qr"),
    text: count((item) => item.delivery === "text"),
  };
}

/**
 * Read-only preview of the payments that the next pass would make from the saved ledgers and the Fee rows. It reads
 * the config, the Fees and the Journal heads of the ledgers. It writes nothing, queues nothing and sends no message.
 * An Account whose ledger is not fresh and valid is `could_not_check`. A Fee row with no Account is
 * `scheduled_unverified`: nothing can say whether it is paid.
 */
export async function previewPayments(deps: PreviewDeps, input: unknown = {}): Promise<PaymentsPreview> {
  checkKeys(inputObject(input), []);
  const now = deps.now();
  const config = await deps.storage.loadConfig(deps.familyId);
  const realFees = await deps.storage.listFees(deps.familyId);
  const states = await loadLedgerStates(deps.storage, deps.familyId, config, now, deps.maxLedgerAgeHours ?? DEFAULT_MAX_LEDGER_AGE_HOURS);
  const today = localDate(now, config.family.timezone);
  const context: Context = { config, month: today.slice(0, 7), day: Number(today.slice(8)), today, states, realFees };
  const derived = deriveFees(freshSnapshots(states), config.accounts, realFees, today);
  const items = [...uncheckedItems(context), ...derivedItems(context, derived), ...scheduledItems(context), ...(await accountFeeItems(context, derived))].sort(byDue);
  return { generatedAt: now.toISOString(), items, summary: summaryOf(items) };
}
