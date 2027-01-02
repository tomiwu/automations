import { localDate, UNKNOWN_CHILD_MESSAGE, type Config, type FetchCount } from "@automations/shared";
import { monthRange, type DueDayRule, type JournalEvent } from "@automations/librus-data";
import { checkChildId, checkKeys, inputObject, withFetches, type ExportDeps } from "@tomiwu/librus-watch";
import { dueDayOverrides } from "./due-day-rules.ts";
import { INPUT_KEYS } from "./input-contracts.ts";
import { DEFAULT_MAX_LEDGER_AGE_HOURS, loadLedgerStates } from "./ledger-view.ts";

const MAX_MONTHS_BACK = 12;
const MONTH_PATTERN = /^(\d{4})-(0[1-9]|1[0-2])$/;

export interface StoredPayment {
  stream: string;
  seq: number;
  eventType: string;
  lastChanged: string;
  childId: string;
  feeId: string;
  organizer: string;
  month: string;
  /** Null when the ledger gives no due date. */
  dueDay: number | null;
  status: "pending" | "paid" | "skipped" | "cancelled";
  amount: number;
  amountSource: string;
  notifiedAt: string | null;
  remindedAt: string | null;
  decidedAt: string | null;
  decidedBy: string | null;
}

export interface StoredPaymentsExport {
  timezone: string;
  month: string;
  /** The time of the last `CheckCompleted` of each Child, or null before the first check. */
  lastSavedAt: Record<string, string | null>;
  payments: StoredPayment[];
}

const monthIndex = (month: string): number => Number(month.slice(0, 4)) * 12 + Number(month.slice(5, 7)) - 1;

function resolveMonth(value: unknown, today: string): string {
  const current = today.slice(0, 7);
  if (value === undefined) return current;
  if (typeof value !== "string" || !MONTH_PATTERN.test(value)) throw new Error("month must be YYYY-MM.");
  if (monthIndex(current) - monthIndex(value) > MAX_MONTHS_BACK) {
    throw new Error(`month must be at most ${MAX_MONTHS_BACK} months back.`);
  }
  return value;
}

const dueDayOf = (value: number | null | undefined): number | null => value ?? null;

/** The due day of a Payment: the rule day for a pending Payment of a Fee with a rule, else the stored day. */
const dueDayWithRule = (p: { status: string; feeId: string; dueDay?: number | null }, overrides: ReadonlyMap<string, number>): number | null =>
  (p.status === "pending" ? overrides.get(p.feeId) : undefined) ?? dueDayOf(p.dueDay);

function paymentOf(head: JournalEvent, overrides: ReadonlyMap<string, number>): StoredPayment {
  const p = head.payload as unknown as Omit<StoredPayment, "stream" | "seq" | "eventType" | "lastChanged">;
  return {
    stream: head.stream, seq: head.seq, eventType: head.eventType, lastChanged: head.recordedAt.toISOString(),
    childId: head.childId, feeId: p.feeId, organizer: p.organizer, month: p.month, dueDay: dueDayWithRule(p, overrides), status: p.status,
    amount: p.amount, amountSource: p.amountSource,
    notifiedAt: p.notifiedAt ?? null, remindedAt: p.remindedAt ?? null, decidedAt: p.decidedAt ?? null, decidedBy: p.decidedBy ?? null,
  };
}

/** A head in the day range, or a head with no day that the Payment `month` names (the stream also ends with `:YYYY-MM`). */
const isOfMonth = (month: string) => (head: JournalEvent): boolean =>
  head.day !== null || (head.payload as { month?: unknown }).month === month;

const byDueDay = (a: StoredPayment, b: StoredPayment): number => (a.dueDay ?? 99) - (b.dueDay ?? 99) || a.stream.localeCompare(b.stream);

/** The time of the last saved check of each Child, or null. */
export function savedAt(childIds: readonly string[], checks: readonly JournalEvent[]): Record<string, string | null> {
  return Object.fromEntries(
    childIds.map((id) => {
      const head = checks.find((check) => check.stream === `check:payments-watch:${id}`);
      return [id, head?.recordedAt.toISOString() ?? null];
    }),
  );
}

export interface StoredPaymentsDeps extends ExportDeps {
  /** The due-day rules of the package storage (#381). Without a rule, the stored due day is the due day. */
  dueDayRules?: readonly DueDayRule[];
}

/** The rule due day of each Fee ID of the saved ledgers of the Accounts that a rule names. It reads the Journal only when there is a rule. */
async function overridesOf(deps: StoredPaymentsDeps, config: Config): Promise<Map<string, number>> {
  const rules = deps.dueDayRules ?? [];
  const accounts = config.accounts.filter((account) => rules.some((rule) => rule.service === account.service));
  if (accounts.length === 0) return new Map();
  const states = await loadLedgerStates(deps.storage, deps.familyId, { ...config, accounts }, deps.runtime.now(), DEFAULT_MAX_LEDGER_AGE_HOURS);
  return dueDayOverrides(states, rules);
}

/**
 * Read-only export: the Payments of one month as the Journal stores them, and the time of the last check of each
 * Child. A Payment with no due day (a balance-only debt) is included when its `month` is the month. It reads Supabase
 * only: the config, the payment heads and the check heads (3 fetches; 4 is the limit). It never returns an account,
 * NIP, title or source URL. With a due-day rule (#381), a `pending` Payment of a ledger Service with a rule has the rule
 * due day (one more fetch: the saved ledgers, 4 in all). A `paid`, `skipped` or `cancelled` Payment keeps its stored due day.
 */
export async function storedPaymentsExport(deps: StoredPaymentsDeps, input: unknown = {}): Promise<StoredPaymentsExport & { fetches?: FetchCount }> {
  const object = inputObject(input);
  checkKeys(object, INPUT_KEYS["./stored-payments"]);
  const childId = checkChildId(object.childId);
  const config = await deps.storage.loadConfig(deps.familyId);
  const timezone = config.family.timezone;
  const month = resolveMonth(object.month, localDate(deps.runtime.now(), timezone));
  const childIds = config.children.map((child) => child.id);
  if (childId !== undefined && !childIds.includes(childId)) throw new Error(UNKNOWN_CHILD_MESSAGE);
  const scope = childId === undefined ? childIds : [childId];
  const heads = await deps.storage.listHeads(deps.familyId, { childId, kinds: ["payment"], ...monthRange(month), includeNoDay: true });
  const checks = await deps.storage.listHeads(deps.familyId, { streams: scope.map((id) => `check:payments-watch:${id}`) });
  const overrides = await overridesOf(deps, config);
  return withFetches(deps, {
    timezone, month, lastSavedAt: savedAt(scope, checks), payments: heads.filter(isOfMonth(month)).map((head) => paymentOf(head, overrides)).sort(byDueDay),
  });
}
