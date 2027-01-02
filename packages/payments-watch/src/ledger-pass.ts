import { type DerivedFee, type DueDayRule, type Fee, type StorageAdapter } from "@automations/librus-data";
import { localDate, t, type Account, type Config, type Runtime } from "@automations/shared";
import { deriveNamedFees } from "./display-name.ts";
import type { FeeSource } from "./fee-source.ts";
import { createLedgerFeeSource } from "./ledger-fee-source.ts";
import { createPaymentOutbox } from "./payment-outbox.ts";
import { DEFAULT_MAX_LEDGER_AGE_HOURS, freshSnapshots, isLedgerAccount, loadLedgerStates, type LedgerState } from "./ledger-view.ts";

export interface LedgerPassDeps {
  runtime: Runtime;
  storage: StorageAdapter;
  familyId: string;
  /** Allow the failure notices (deployment config `remindersEnabled`). Off: the pass stores Payments and queues nothing. */
  remindersEnabled: boolean;
  /** The Payments are in the Journal only (deployment config `dashboardReadJournal`). Derived Payments need it. */
  journalPrimary: boolean;
  /** The source for the Fees that no ledger covers (config amounts and organizer pages). */
  fallback: FeeSource;
  maxLedgerAgeHours?: number;
  /** The due-day rules of the package storage (#381). A ledger charge of a Service with a rule is due on the rule day. */
  dueDayRules?: readonly DueDayRule[];
}

export interface LedgerPass {
  source: FeeSource;
  derivedFees: DerivedFee[];
  states: LedgerState[];
}

/** The ledger Accounts that this pass must read: all of them when deriving, else the ones that an enabled real Fee uses. */
function accountsToRead(config: Config, fees: readonly Fee[], derive: boolean): Account[] {
  const used = new Set(fees.filter((fee) => fee.enabled && fee.accountId).map((fee) => fee.accountId));
  return config.accounts.filter((account) => isLedgerAccount(account) && (derive || used.has(account.id)));
}

/** One failure notice a day for each Recipient of the Child, for an Account that could not be checked. */
async function noticeUnchecked(deps: LedgerPassDeps, config: Config, state: LedgerState, today: string): Promise<void> {
  const { account } = state;
  deps.runtime.log("warn", `ledger ${account.service}: could not check (${state.reason ?? "unknown"})`);
  const child = config.children.find((candidate) => candidate.id === account.child_id);
  if (!child) return;
  const outbox = createPaymentOutbox(deps.storage, deps.remindersEnabled);
  for (const recipient of config.recipients.filter((candidate) => candidate.child_ids.includes(child.id))) {
    await outbox.enqueue("ledger-failure", [account.id, today, recipient.telegram_chat_id], {
      familyId: deps.familyId,
      chatId: recipient.telegram_chat_id,
      text: t(recipient.language, "payment.ledger_unchecked", { child: child.name, organizer: account.service }),
    });
  }
}

function deriveMode(deps: LedgerPassDeps): boolean {
  if (!deps.journalPrimary) deps.runtime.log("warn", "ledger payments: dashboardReadJournal is off, so no Payment is derived from saved ledgers");
  return deps.journalPrimary;
}

/**
 * Reads the saved ledgers once and builds the Fee source of the pass. It never logs in and never fetches an organizer.
 * It derives Payments whenever `journalPrimary` is on, with reminders on or off. Only a fresh ledger (check head `ok`
 * and at most `maxLedgerAgeHours` old) gives Payments. An Account that is not fresh gives no Payment, no cancel and no QR,
 * and (with reminders on) one failure notice a day for each Recipient of the Child.
 */
export async function prepareLedgerPass(deps: LedgerPassDeps): Promise<LedgerPass> {
  const now = deps.runtime.now();
  const config = await deps.storage.loadConfig(deps.familyId);
  const realFees = await deps.storage.listFees(deps.familyId);
  const derive = deriveMode(deps);
  const accounts = accountsToRead(config, realFees, derive);
  const states = accounts.length === 0 ? [] : await loadLedgerStates(deps.storage, deps.familyId, { ...config, accounts }, now, deps.maxLedgerAgeHours ?? DEFAULT_MAX_LEDGER_AGE_HOURS);
  const today = localDate(now, config.family.timezone);
  for (const state of states.filter((item) => !item.fresh)) await noticeUnchecked(deps, config, state, today);
  const derivedFees = derive ? deriveNamedFees(freshSnapshots(states), config, realFees, today, deps.dueDayRules) : [];
  const source = createLedgerFeeSource({ states, derived: derivedFees, realFees, today, fallback: deps.fallback });
  return { source, derivedFees, states };
}
