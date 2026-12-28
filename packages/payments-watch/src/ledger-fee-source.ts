import {
  amountOfCharges,
  assignCharge,
  bannerAgrees,
  coverCharges,
  coverageDate,
  type CoveredCharge,
  type DerivedFee,
  type Fee,
  type LedgerEntry,
} from "@automations/librus-data";
import type { FeeAmount, FeeSource, PageObservation } from "./fee-source.ts";
import type { LedgerState } from "./ledger-view.ts";

export interface LedgerFeeSourceDeps {
  states: readonly LedgerState[];
  /** The Fees that `deriveFees` made from the fresh ledgers. */
  derived: readonly DerivedFee[];
  /** The real Fees of the Family. */
  realFees: readonly Fee[];
  /** `YYYY-MM-DD` in the Family time zone. */
  today: string;
  /** The source for the Fees that no ledger covers (config amounts and organizer pages). */
  fallback: FeeSource;
}

const key = (fee: Fee, month: string): string => `${fee.id}:${month}`;

function derivedAmount(fee: DerivedFee, month: string): FeeAmount | undefined {
  const amount = fee.amounts[month];
  return amount === undefined ? undefined : { feeId: fee.id, month, amount, source: "page" };
}

/** The charges of the month that the real Fee owns among the enabled Fees of its Account. */
function chargesOf(state: LedgerState, fee: Fee, accountFees: readonly Fee[], month: string, today: string): CoveredCharge[] {
  const entries = state.snapshot?.entries ?? [];
  return coverCharges(entries, today).filter(
    (item) => item.entry.date.startsWith(`${month}-`) && assignCharge(accountFees, item.entry)?.id === fee.id,
  );
}

/** The ledger entries of the charges of a derived Fee in the month: its title, not claimed by a real Fee of the Account. */
function derivedEntries(state: LedgerState, fee: DerivedFee, accountFees: readonly Fee[], month: string): LedgerEntry[] {
  return (state.snapshot?.entries ?? []).filter(
    (item) => item.kind === "charge" && item.title === fee.title && item.date.startsWith(`${month}-`) && !assignCharge(accountFees, item),
  );
}

/**
 * The Fee source for saved ledgers. It never logs in and never fetches. A Fee that a derived Fee stands for takes
 * its amount from the derived Fee. A real Fee with an Account of a ledger Service takes its amount from the fresh
 * snapshot, and gives no amount when the ledger is not fresh (could not check: no Payment, no cancel).
 * Any other Fee goes to the fallback source.
 */
export function createLedgerFeeSource(deps: LedgerFeeSourceDeps): FeeSource {
  const observations = new Map<string, PageObservation>();
  const settled = new Set<string>();
  const { states } = deps;
  const derivedOf = new Map(deps.derived.map((fee) => [fee.id, fee]));
  const stateOf = (fee: Fee): LedgerState | undefined => (fee.accountId ? deps.states.find((state) => state.account.id === fee.accountId) : undefined);

  function fromSnapshot(state: LedgerState, fee: Fee, month: string): FeeAmount | undefined {
    const snapshot = state.snapshot!;
    if (snapshot.entries.length === 0) return undefined;
    const accountFees = deps.realFees.filter((item) => item.enabled && item.accountId === fee.accountId);
    const charges = chargesOf(state, fee, accountFees, month, deps.today);
    if (charges.length === 0) {
      observations.set(key(fee, month), { kind: "candidate", reason: "organizer_void", evidence: `${snapshot.service}:charge_absent` });
      return undefined;
    }
    observations.set(key(fee, month), { kind: "listed" });
    const { amount, settled: covered } = amountOfCharges(charges);
    if (covered && bannerAgrees(snapshot, coverCharges(snapshot.entries, deps.today), deps.today)) settled.add(key(fee, month));
    return { feeId: fee.id, month, amount, source: "page" };
  }

  async function fromRealFee(state: LedgerState, fee: Fee, month: string): Promise<FeeAmount | undefined> {
    if (!state.fresh || !state.snapshot) return undefined;
    const found = fromSnapshot(state, fee, month);
    const configured = fee.amounts[month];
    return found && configured !== undefined && configured !== found.amount ? { ...found, configAmount: configured } : found;
  }

  function paidOnOf(fee: Fee, month: string): string | null {
    const state = stateOf(fee) ?? states.find((item) => item.account.id === derivedOf.get(fee.id)?.accountId);
    if (!state?.fresh || !state.snapshot) return null;
    const accountFees = deps.realFees.filter((item) => item.enabled && item.accountId === state.account.id);
    const derived = derivedOf.get(fee.id);
    const group = derived ? derivedEntries(state, derived, accountFees, month) : chargesOf(state, fee, accountFees, month, deps.today).map((item) => item.entry);
    return coverageDate(state.snapshot.entries, group);
  }

  return {
    paidOnFor: (fee, month) => paidOnOf(fee, month),
    observationFor: (fee, month) => observations.get(key(fee, month)) ?? deps.fallback.observationFor?.(fee, month),
    serviceOf: (fee) => derivedOf.get(fee.id)?.service ?? stateOf(fee)?.account.service,
    async amountFor(fee, month) {
      observations.delete(key(fee, month));
      settled.delete(key(fee, month));
      const derived = derivedOf.get(fee.id);
      if (derived) return derivedAmount(derived, month);
      const state = stateOf(fee);
      return state ? fromRealFee(state, fee, month) : deps.fallback.amountFor(fee, month);
    },
    async settledFor(fee, month) {
      const derived = derivedOf.get(fee.id);
      if (derived) return derived.settledMonths.includes(month);
      return settled.has(key(fee, month));
    },
  };
}
