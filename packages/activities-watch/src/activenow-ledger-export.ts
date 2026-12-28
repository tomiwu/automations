import { localDate, type FetchCount, type FetchCounter, type Runtime } from "@automations/shared";
import type { LedgerBannerState, LedgerCheckOutcome, LedgerEntryKind, LedgerTransfer, StorageAdapter } from "@automations/librus-data";
import { withFetches } from "@tomiwu/librus-watch";
import { ledgerFailureOutcome, readActiveNowLedger } from "./activenow-ledger.ts";
import { loginOf, messageOf } from "./activenow-source.ts";
import { checkKeys, inputObject } from "./exports.ts";
import { INPUT_KEYS } from "./input-contracts.ts";
import { createHttp } from "./http.ts";
import { activityTargets, type ActivityTarget } from "./targets.ts";

const MAX_ERROR = 200;
const DEFAULT_MONTHS_BACK = 3;
const MAX_MONTHS_BACK = 6;

export interface LedgerExportDeps {
  runtime: Runtime;
  storage: StorageAdapter;
  familyId: string;
  counter?: FetchCounter;
}

export interface LedgerExportEntry {
  date: string;
  title: string;
  amount: number;
  kind: LedgerEntryKind;
  upcoming: boolean;
}

export interface LedgerExportAccount {
  accountId: string;
  childId: string;
  child: string;
  group: string | null;
  banner: LedgerBannerState | null;
  transfer: LedgerTransfer | null;
  entries: LedgerExportEntry[];
  olderEntries: number;
  error: string | null;
  outcome: LedgerCheckOutcome;
}

export interface ActivenowLedgerExport {
  today: string;
  from: string;
  accounts: LedgerExportAccount[];
}

const isMonthsBack = (value: unknown): value is number =>
  Number.isInteger(value) && (value as number) >= 1 && (value as number) <= MAX_MONTHS_BACK;

function resolveMonthsBack(value: unknown): number {
  if (value === undefined) return DEFAULT_MONTHS_BACK;
  if (!isMonthsBack(value)) throw new Error(`monthsBack must be an integer 1..${MAX_MONTHS_BACK}.`);
  return value;
}

/** The first day of the month `monthsBack - 1` months before the month of `today`. */
export function fromDay(today: string, monthsBack: number): string {
  const [year, month] = today.split("-").map(Number) as [number, number];
  const index = year * 12 + (month - 1) - (monthsBack - 1);
  return `${Math.floor(index / 12)}-${String((index % 12) + 1).padStart(2, "0")}-01`;
}

const shortError = (error: unknown): string => messageOf(error).replace(/\s+/g, " ").slice(0, MAX_ERROR);

function shell(target: ActivityTarget): LedgerExportAccount {
  const { account, child } = target;
  return {
    accountId: account.id, childId: account.child_id, child: child.name, group: account.group ?? null,
    banner: null, transfer: null, entries: [], olderEntries: 0, error: null, outcome: "ok",
  };
}

async function readAccount(deps: LedgerExportDeps, target: ActivityTarget, window: { today: string; from: string }): Promise<LedgerExportAccount> {
  const { account, child } = target;
  const read = await readActiveNowLedger(createHttp(deps.runtime), account.origin, await loginOf(deps.runtime, account), account.group ?? child.name);
  const entries = read.entries.filter((entry) => entry.date >= window.from);
  return {
    ...shell(target),
    banner: read.banner,
    transfer: read.transfer ?? null,
    entries: entries.map(({ date, title, amount, kind }) => ({ date, title, amount, kind, upcoming: date > window.today })),
    olderEntries: read.entries.length - entries.length,
  };
}

async function readOrFail(deps: LedgerExportDeps, target: ActivityTarget, window: { today: string; from: string }): Promise<LedgerExportAccount> {
  try {
    return await readAccount(deps, target, window);
  } catch (error) {
    return { ...shell(target), error: shortError(error), outcome: ledgerFailureOutcome(error) };
  }
}

const stops = (outcome: LedgerCheckOutcome): boolean => outcome === "block" || outcome === "login_redirect";

const notRead = (target: ActivityTarget, after: LedgerCheckOutcome): LedgerExportAccount => ({
  ...shell(target), outcome: after, error: `not read: stopped after ${after}`,
});

/**
 * Read-only diagnostics: a live read of the ledger of each enabled ActiveNow Account. It ignores the 20 hour
 * rule and writes nothing (no Journal event, no cache). A block page or a login redirect stops the later Accounts.
 */
export async function activenowLedgerExport(
  deps: LedgerExportDeps,
  input: unknown = {},
): Promise<ActivenowLedgerExport & { fetches?: FetchCount }> {
  const object = inputObject(input);
  checkKeys(object, INPUT_KEYS["./activenow-ledger"]);
  const monthsBack = resolveMonthsBack(object.monthsBack);
  const config = await deps.storage.loadConfig(deps.familyId);
  const today = localDate(deps.runtime.now(), config.family.timezone);
  const window = { today, from: fromDay(today, monthsBack) };
  const accounts: LedgerExportAccount[] = [];
  let stopped: LedgerCheckOutcome | undefined;
  for (const target of activityTargets(config).targets.filter(({ account }) => account.service === "activenow")) {
    const account = stopped ? notRead(target, stopped) : await readOrFail(deps, target, window);
    accounts.push(account);
    if (stops(account.outcome)) stopped = account.outcome;
  }
  deps.runtime.log("info", `activenow-ledger export: accounts=${accounts.length} failed=${accounts.filter((a) => a.outcome !== "ok").length}`);
  return withFetches(deps, { today, from: window.from, accounts });
}
