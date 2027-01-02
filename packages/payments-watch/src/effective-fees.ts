import {
  isDerivedFeeId,
  type DerivedFee,
  type DueDayRule,
  type Fee,
  type JournalEvent,
  type StorageAdapter,
} from "@automations/librus-data";
import { localDate } from "@automations/shared";
import { deriveNamedFees } from "./display-name.ts";
import { dueDayOverrides, withRuleDay } from "./due-day-rules.ts";
import { DEFAULT_MAX_LEDGER_AGE_HOURS, freshSnapshots, loadLedgerStates, type LedgerState } from "./ledger-view.ts";

const text = (payload: Record<string, unknown>, key: string): string => (typeof payload[key] === "string" ? payload[key] : "");

/**
 * A Fee that is rebuilt from the head of a `payment:` stream, when no real Fee and no fresh ledger gives it. It has no
 * bank account and no title, so its delivery is text only. Its Account is unknown, so it is not a "no login" Fee.
 */
export function fallbackFeeFromHead(head: JournalEvent): Fee | undefined {
  const payload = head.payload;
  const id = text(payload, "feeId");
  const dueDay = typeof payload.dueDay === "number" ? payload.dueDay : null;
  if (!id) return undefined;
  const organizer = text(payload, "organizer");
  return {
    id,
    familyId: head.familyId,
    childId: head.childId,
    organizer,
    recipientName: "",
    nip: null,
    account: "",
    title: organizer,
    payerId: null,
    exactTitle: false,
    dueDay,
    notifyDay: 1,
    reminderDay: dueDay ?? 15,
    amounts: {},
    sourceUrl: null,
    accountId: null,
    enabled: true,
    paymentUrl: null,
    payuOnly: false,
  };
}

/** The Fees plus a fallback Fee for each payment head whose Fee is not in the list. */
export function withFallbackFees(fees: readonly Fee[], heads: readonly JournalEvent[]): Fee[] {
  const known = new Set(fees.map((fee) => fee.id));
  const extra: Fee[] = [];
  for (const head of heads) {
    const fallback = head.stream.startsWith("payment:") ? fallbackFeeFromHead(head) : undefined;
    if (fallback && !known.has(fallback.id)) {
      known.add(fallback.id);
      extra.push(fallback);
    }
  }
  return [...fees, ...extra];
}

export interface EffectiveFeesOptions {
  /** When false, the `payments` table is the source of Payments, so only the real Fees count. Default false. */
  journalPrimary?: boolean;
  now?: Date;
  maxLedgerAgeHours?: number;
  /** The payment heads, when the caller read them already. */
  heads?: readonly JournalEvent[];
  /** False: never read the saved ledgers. A Payment whose Fee is not real then gets a fallback Fee. Default true. */
  withLedgers?: boolean;
  /**
   * The due-day rules (#381). A Fee of a ledger Service with a rule gets the rule due day, also a fallback Fee of a Payment whose
   * ledger is not fresh. The rule is applied to the Fee; the readers of a Payment that is not pending keep the stored due day.
   */
  dueDayRules?: readonly DueDayRule[];
}

interface DerivedResult {
  fees: DerivedFee[];
  /** The rule due day of each derived Fee ID, also for a ledger that is not fresh. */
  overrides: Map<string, number>;
}

async function derivedFor(storage: StorageAdapter, familyId: string, real: readonly Fee[], options: EffectiveFeesOptions): Promise<DerivedResult> {
  const config = await storage.loadConfig(familyId);
  const now = options.now ?? new Date();
  const states: LedgerState[] = await loadLedgerStates(storage, familyId, config, now, options.maxLedgerAgeHours ?? DEFAULT_MAX_LEDGER_AGE_HOURS);
  const today = localDate(now, config.family.timezone);
  const rules = options.dueDayRules ?? [];
  return { fees: deriveNamedFees(freshSnapshots(states), config, real, today, rules), overrides: dueDayOverrides(states, rules) };
}

const NO_DERIVED: DerivedResult = { fees: [], overrides: new Map() };

/**
 * The one Fee list for the engine, the callback, the delivery, the Dashboard and the exports: the real Fees, the Fees
 * derived from the fresh saved ledgers, and a fallback Fee for a Payment whose ledger row is gone. The ledgers are read
 * only when a payment head has a derived Fee ID that no real Fee gives. Without `journalPrimary` it is the real Fees only.
 * With `dueDayRules`, a Fee of a Service with a rule has the rule due day (see `EffectiveFeesOptions.dueDayRules`).
 */
export async function listEffectiveFees(storage: StorageAdapter, familyId: string, options: EffectiveFeesOptions = {}): Promise<Fee[]> {
  const real = await storage.listFees(familyId);
  if (!options.journalPrimary) return real;
  const heads = options.heads ?? (await storage.listHeads(familyId, { kinds: ["payment"] }));
  const known = new Set(real.map((fee) => fee.id));
  const orphans = heads.some((head) => isDerivedFeeId(text(head.payload, "feeId")) && !known.has(text(head.payload, "feeId")));
  const derived = orphans && options.withLedgers !== false ? await derivedFor(storage, familyId, real, options) : NO_DERIVED;
  const fees = withFallbackFees([...real, ...derived.fees.filter((fee) => !known.has(fee.id))], heads);
  return fees.map((fee) => withRuleDay(fee, derived.overrides));
}
