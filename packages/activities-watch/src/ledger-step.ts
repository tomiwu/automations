import { ledgerCheckStream } from "@automations/librus-data";
import type { JournalEvent, LedgerCheckOutcome, StorageAdapter } from "@automations/librus-data";
import { belowReserve, formatReserveSkip, type FetchBudget, type Runtime } from "@automations/shared";
import { readActiveNowLedger, type ActiveNowLedgerRead } from "./activenow-ledger.ts";
import { isActiveNowBlock, isActiveNowLoginRedirect, type ActiveNowRun } from "./activenow-source.ts";
import { createHttp } from "./http.ts";
import { appendLedger, appendLedgerFailure } from "./ledger-journal.ts";
import type { ActivityTarget } from "./targets.ts";

/** The ledger of an Account is due when its last attempt is older than this. Two runs a day give one attempt a day. */
export const LEDGER_DUE_AFTER_MS = 20 * 60 * 60 * 1000;

export interface LedgerStepDeps {
  runtime: Runtime;
  storage: StorageAdapter;
  familyId: string;
  /** All targets of the run. Only the ActiveNow ones are read. */
  targets: readonly ActivityTarget[];
  /** The sessions of the Sessions step, and its block flag. */
  run: ActiveNowRun;
  budget?: FetchBudget;
  fetchReserve?: number;
}

export interface LedgerSummary {
  accounts: number;
  due: number;
  read: number;
  changed: number;
  failed: number;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

export const formatLedgerSummary = (s: LedgerSummary): string =>
  `ledger: accounts=${s.accounts} due=${s.due} read=${s.read} changed=${s.changed} failed=${s.failed}`;

/** True when the head of the check stream is missing or its `readAt` is older than 20 hours. Any outcome counts. */
export function isLedgerDue(head: JournalEvent | undefined, now: Date): boolean {
  if (!head) return true;
  const readAt = Date.parse(String((head.payload as { readAt?: unknown }).readAt));
  return Number.isNaN(readAt) || now.getTime() - readAt > LEDGER_DUE_AFTER_MS;
}

/** The latest check head of each Account, read with one `listHeads` call. */
type CheckHeads = ReadonlyMap<string, JournalEvent>;

async function readCheckHeads(deps: LedgerStepDeps, targets: readonly ActivityTarget[]): Promise<CheckHeads> {
  if (targets.length === 0) return new Map();
  const streams = targets.map(({ account }) => ledgerCheckStream(account.id));
  return new Map((await deps.storage.listHeads(deps.familyId, { streams })).map((head) => [head.stream, head]));
}

const headOfAccount = (heads: CheckHeads, target: ActivityTarget): JournalEvent | undefined => heads.get(ledgerCheckStream(target.account.id));

interface Failure {
  outcome: Exclude<LedgerCheckOutcome, "ok">;
  message: string;
}

function classify(error: unknown): Failure {
  const message = messageOf(error);
  if (isActiveNowBlock(error)) return { outcome: "block", message };
  return { outcome: isActiveNowLoginRedirect(error) ? "login_redirect" : "error", message };
}

/** Reads on the session of the Sessions step when there is one. Otherwise it logs in once. */
async function readOne(deps: LedgerStepDeps, target: ActivityTarget): Promise<ActiveNowLedgerRead> {
  const { account, child } = target;
  const shared = deps.run.sessions.get(account.id);
  if (shared) return readActiveNowLedger(shared.http, account.origin, null, account.group ?? child.name, { panel: shared.panel });
  const secrets = { login: await deps.runtime.secret(account.login_secret), password: await deps.runtime.secret(account.password_secret) };
  return readActiveNowLedger(createHttp(deps.runtime), account.origin, secrets, account.group ?? child.name);
}

const loginKey = (target: ActivityTarget): string => `${target.account.origin}|${target.account.login_secret}`;

/**
 * Reads the ledger of each due ActiveNow Account and saves it in the Journal. A failed read saves only a
 * `LedgerChecked` event with the outcome. A block page stops all later reads of the run. A login redirect
 * stops the later reads of the same login. It sends no Telegram message and logs no ledger value.
 */
export async function runLedgerStep(deps: LedgerStepDeps): Promise<LedgerSummary> {
  const all = deps.targets.filter(({ account }) => account.service === "activenow");
  const heads = await readCheckHeads(deps, all);
  const now = deps.runtime.now();
  const due = all.filter((target) => isLedgerDue(headOfAccount(heads, target), now));
  const summary: LedgerSummary = { accounts: all.length, due: due.length, read: 0, changed: 0, failed: 0 };
  if (due.length > 0 && !(await skipReason(deps))) await readDue(deps, due, heads, summary);
  deps.runtime.log("info", formatLedgerSummary(summary));
  return summary;
}

/** Logs and returns a reason when no request may go out. */
async function skipReason(deps: LedgerStepDeps): Promise<string | null> {
  if (deps.run.blocked) {
    deps.runtime.log("warn", "ledger: skipped, ActiveNow blocked this network in this run");
    return "blocked";
  }
  if (await belowReserve(deps.budget, deps.fetchReserve)) {
    deps.runtime.log("warn", formatReserveSkip(["activenow ledger"]));
    return "reserve";
  }
  return null;
}

/** What stops the later reads of the run: a block page stops all, a login redirect stops one login. */
interface Stops {
  blocked: boolean;
  logins: Set<string>;
}

const isStopped = (stops: Stops, target: ActivityTarget): boolean => stops.blocked || stops.logins.has(loginKey(target));

function noteStop(stops: Stops, target: ActivityTarget, failure: Failure | null): void {
  if (failure?.outcome === "block") stops.blocked = true;
  if (failure?.outcome === "login_redirect") stops.logins.add(loginKey(target));
}

async function readDue(deps: LedgerStepDeps, due: readonly ActivityTarget[], heads: CheckHeads, summary: LedgerSummary): Promise<void> {
  const stops: Stops = { blocked: false, logins: new Set() };
  for (const target of due) {
    if (isStopped(stops, target)) continue;
    noteStop(stops, target, await readAndSave(deps, target, headOfAccount(heads, target) ?? null, summary));
  }
}

/** Reads and saves one Account. Returns the failure when the read failed. A storage error is not caught. */
async function readAndSave(deps: LedgerStepDeps, target: ActivityTarget, checkHead: JournalEvent | null, summary: LedgerSummary): Promise<Failure | null> {
  const { account } = target;
  let read: ActiveNowLedgerRead;
  try {
    read = await readOne(deps, target);
  } catch (error) {
    const failure = classify(error);
    if (failure.outcome === "error") deps.runtime.log("warn", `ledger: read failed: ${failure.message}`);
    await appendLedgerFailure(deps.storage, deps.familyId, { account, outcome: failure.outcome, error: failure.message, now: deps.runtime.now(), checkHead });
    summary.failed += 1;
    return failure;
  }
  const count = await appendLedger(deps.storage, deps.familyId, { account, snapshot: { ...read, accountId: account.id }, now: deps.runtime.now(), checkHead });
  summary.read += 1;
  if (count > 1) summary.changed += 1;
  return null;
}
