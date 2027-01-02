import { ledgerCheckStream, ledgerStream, type JournalEvent, type LedgerCheck, type LedgerSnapshot, type StorageAdapter } from "@automations/librus-data";
import type { Account, Config } from "@automations/shared";

/** The Services whose ledgers `activities-watch` saves in the Journal. */
export const LEDGER_SERVICES: readonly string[] = ["activenow", "edusky", "mondo"];

/** Hours: the 20 hour cadence of `activities-watch` plus a margin of 6 hours. */
export const DEFAULT_MAX_LEDGER_AGE_HOURS = 26;

const HOUR_MS = 3_600_000;

export type UncheckedReason = "missing" | "stale" | "login_redirect" | "block" | "error";

/** The saved ledger of one Account, and whether it is fresh and valid. A ledger that is not fresh has no snapshot. */
export interface LedgerState {
  account: Account;
  fresh: boolean;
  reason?: UncheckedReason;
  snapshot?: LedgerSnapshot;
  /**
   * The last saved snapshot, also when the ledger is not fresh. Only the due-day rules read it, to know the Service
   * of a stored Payment. Never use it for an amount or a status.
   */
  saved?: LedgerSnapshot;
  /** The `readAt` of the check head, when there is one. */
  readAt?: string;
}

export const isLedgerAccount = (account: Account): boolean => account.enabled && LEDGER_SERVICES.includes(account.service);

const OUTCOMES = new Set(["login_redirect", "block", "error"]);

function unchecked(account: Account, reason: UncheckedReason, readAt?: string, saved?: LedgerSnapshot): LedgerState {
  return { account, fresh: false, reason, ...(readAt === undefined ? {} : { readAt }), ...(saved === undefined ? {} : { saved }) };
}

const readAtOf = (payload: Partial<LedgerCheck>): string | undefined => (typeof payload.readAt === "string" ? payload.readAt : undefined);

const outcomeProblem = (outcome: unknown): UncheckedReason | undefined =>
  outcome === "ok" ? undefined : OUTCOMES.has(String(outcome)) ? (outcome as UncheckedReason) : "error";

function ageProblem(readAt: string | undefined, now: Date, maxAgeHours: number): UncheckedReason | undefined {
  const age = now.getTime() - new Date(readAt ?? Number.NaN).getTime();
  if (Number.isNaN(age)) return "error";
  return age <= maxAgeHours * HOUR_MS ? undefined : "stale";
}

/** Why a check head is not usable, or undefined when it is fresh and valid. */
function checkProblem(check: JournalEvent, now: Date, maxAgeHours: number): UncheckedReason | undefined {
  const payload = check.payload as unknown as Partial<LedgerCheck>;
  return outcomeProblem(payload.outcome) ?? ageProblem(readAtOf(payload), now, maxAgeHours);
}

/**
 * Fresh and valid: the check head exists, its outcome is `ok`, and its `readAt` is at most `maxAgeHours` old.
 * Else the Account is `could not check`, and the older snapshot is never used.
 */
function stateOf(account: Account, check: JournalEvent | undefined, ledger: JournalEvent | undefined, now: Date, maxAgeHours: number): LedgerState {
  const saved = ledger === undefined ? undefined : (ledger.payload as unknown as LedgerSnapshot);
  if (!check) return unchecked(account, "missing", undefined, saved);
  const readAt = readAtOf(check.payload as unknown as Partial<LedgerCheck>);
  const problem = checkProblem(check, now, maxAgeHours);
  if (problem) return unchecked(account, problem, readAt, saved);
  if (!ledger) return unchecked(account, "missing", readAt);
  return { account, fresh: true, snapshot: ledger.payload as unknown as LedgerSnapshot, readAt };
}

/** Reads the saved ledgers and their check heads of the enabled ledger Accounts of the Config. One Journal read. */
export async function loadLedgerStates(
  storage: StorageAdapter,
  familyId: string,
  config: Config,
  now: Date,
  maxAgeHours: number = DEFAULT_MAX_LEDGER_AGE_HOURS,
): Promise<LedgerState[]> {
  const accounts = config.accounts.filter(isLedgerAccount);
  if (accounts.length === 0) return [];
  const streams = accounts.flatMap((account) => [ledgerStream(account.id), ledgerCheckStream(account.id)]);
  const heads = await storage.listHeads(familyId, { streams });
  const headOf = (stream: string): JournalEvent | undefined => heads.find((head) => head.stream === stream);
  return accounts.map((account) => stateOf(account, headOf(ledgerCheckStream(account.id)), headOf(ledgerStream(account.id)), now, maxAgeHours));
}

/** The fresh snapshots of the states. */
export const freshSnapshots = (states: readonly LedgerState[]): LedgerSnapshot[] =>
  states.flatMap((state) => (state.fresh && state.snapshot ? [state.snapshot] : []));

/** The IDs of the Accounts whose saved ledger is fresh and valid. */
export const freshAccountIds = (states: readonly LedgerState[]): Set<string> =>
  new Set(states.filter((state) => state.fresh).map((state) => state.account.id));
