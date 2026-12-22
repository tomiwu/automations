import { localDate, type FetchCount, type FetchCounter, type Runtime } from "@automations/shared";
import type { LedgerBannerState, LedgerEntryKind, LedgerTransfer, StorageAdapter } from "@automations/librus-data";
import { withFetches } from "@tomiwu/librus-watch";
import { readActiveNowLedger } from "./activenow-ledger.ts";
import { isActiveNowBlock, isActiveNowLoginRedirect } from "./activenow-source.ts";
import { checkKeys, inputObject } from "./exports.ts";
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

export type LedgerExportOutcome = "ok" | "login_redirect" | "block" | "error";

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
  outcome: LedgerExportOutcome;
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

const shortError = (error: unknown): string => (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").slice(0, MAX_ERROR);

function shell(target: ActivityTarget): LedgerExportAccount {
  const { account, child } = target;
  return {
    accountId: account.id, childId: account.child_id, child: child.name, group: account.group ?? null,
    banner: null, transfer: null, entries: [], olderEntries: 0, error: null, outcome: "ok",
  };
}

function outcomeOf(error: unknown): Exclude<LedgerExportOutcome, "ok"> {
  if (isActiveNowBlock(error)) return "block";
  return isActiveNowLoginRedirect(error) ? "login_redirect" : "error";
}

async function readAccount(deps: LedgerExportDeps, target: ActivityTarget, window: { today: string; from: string }): Promise<LedgerExportAccount> {
  const { account, child } = target;
  const secrets = { login: await deps.runtime.secret(account.login_secret), password: await deps.runtime.secret(account.password_secret) };
  const read = await readActiveNowLedger(createHttp(deps.runtime), account.origin, secrets, account.group ?? child.name);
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
    return { ...shell(target), error: shortError(error), outcome: outcomeOf(error) };
  }
}

const stops = (account: LedgerExportAccount): boolean => account.outcome === "block" || account.outcome === "login_redirect";

/**
 * Read-only diagnostics: a live read of the ledger of each enabled ActiveNow Account. It ignores the 20 hour
 * rule and writes nothing (no Journal event, no cache). A block page or a login redirect stops the later Accounts.
 */
export async function activenowLedgerExport(
  deps: LedgerExportDeps,
  input: unknown = {},
): Promise<ActivenowLedgerExport & { fetches?: FetchCount }> {
  const object = inputObject(input);
  checkKeys(object, ["monthsBack"]);
  const monthsBack = resolveMonthsBack(object.monthsBack);
  const config = await deps.storage.loadConfig(deps.familyId);
  const today = localDate(deps.runtime.now(), config.family.timezone);
  const window = { today, from: fromDay(today, monthsBack) };
  const accounts: LedgerExportAccount[] = [];
  let stopped: LedgerExportAccount | undefined;
  for (const target of activityTargets(config).targets.filter(({ account }) => account.service === "activenow")) {
    accounts.push(stopped ? { ...shell(target), outcome: stopped.outcome, error: `not read: stopped after ${stopped.outcome}` } : await readOrFail(deps, target, window));
    if (!stopped && stops(accounts[accounts.length - 1]!)) stopped = accounts[accounts.length - 1];
  }
  deps.runtime.log("info", `activenow-ledger export: accounts=${accounts.length} failed=${accounts.filter((a) => a.outcome !== "ok").length}`);
  return withFetches(deps, { today, from: window.from, accounts });
}
