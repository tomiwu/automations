import { ledgerCheckStream } from "@automations/librus-data";
import type { JournalEvent, LedgerCheckOutcome, StorageAdapter } from "@automations/librus-data";
import { belowReserve, formatReserveSkip, type FetchBudget, type PartialFailure, type Runtime } from "@automations/shared";
import { ledgerFailureOutcome, readActiveNowLedger, type ActiveNowLedgerRead } from "./activenow-ledger.ts";
import { loginOf, messageOf, type ActiveNowRun } from "./activenow-source.ts";
import { createEduskyLedgerReader, type EduskyLedgerReader } from "./edusky-ledger.ts";
import { createHttp } from "./http.ts";
import { saveShape, type DiagnosticsStore } from "./ledger-diagnostics.ts";
import { ShapeFailure } from "./ledger-shape.ts";
import { appendLedger, appendLedgerFailure } from "./ledger-journal.ts";
import { LedgerReadFailure } from "./ledger-failure.ts";
import { readMondoLedger } from "./mondo-ledger.ts";
import { newOrganizerRun, type OrganizerRun } from "./organizer-run.ts";
import type { ActivityTarget } from "./targets.ts";

/** The ledger of an Account is due when its last successful read is older than this. Two runs a day give one read a day. */
export const LEDGER_DUE_AFTER_MS = 20 * 60 * 60 * 1000;

/** The ledger of an Account is due again when its last attempt failed and is older than this (the next run, 8 hours later, retries). */
export const LEDGER_RETRY_AFTER_MS = 6 * 60 * 60 * 1000;

export interface LedgerStepDeps {
  runtime: Runtime;
  storage: StorageAdapter;
  familyId: string;
  /** All targets of the run: ActiveNow, Edusky and Mondo Accounts. */
  targets: readonly ActivityTarget[];
  /** The ActiveNow sessions of the Sessions step, and its block flag. */
  run: ActiveNowRun;
  /** The Edusky tokens and Mondo sessions of the Sessions step. Without it every read logs in. */
  organizers?: OrganizerRun;
  budget?: FetchBudget;
  fetchReserve?: number;
  /** Where the shape records of unknown rows go (the package storage). Without it nothing is recorded. */
  diagnostics?: DiagnosticsStore;
}

export interface LedgerSummary {
  accounts: number;
  due: number;
  read: number;
  changed: number;
  failed: number;
  /** One entry for each due ledger that was not read: the failed read and the reads that a block or login redirect stopped. No account ID. */
  partialFailures: PartialFailure[];
}

const ledgerFailure = (target: ActivityTarget, outcome: string): PartialFailure => ({ part: "ledger", service: target.account.service, outcome });

export const formatLedgerSummary = (s: LedgerSummary): string =>
  `ledger: accounts=${s.accounts} due=${s.due} read=${s.read} changed=${s.changed} failed=${s.failed}`;

/**
 * True when the head of the check stream is missing or its `readAt` is not valid. Else it is true when `readAt` is older
 * than 20 hours (outcome `ok`, or no outcome), or older than 6 hours (any other outcome: a failed read gets one more attempt).
 */
export function isLedgerDue(head: JournalEvent | undefined, now: Date): boolean {
  if (!head) return true;
  const payload = head.payload as { readAt?: unknown; outcome?: unknown };
  const readAt = Date.parse(String(payload.readAt));
  const failed = payload.outcome !== undefined && payload.outcome !== "ok";
  const limit = failed ? LEDGER_RETRY_AFTER_MS : LEDGER_DUE_AFTER_MS;
  return Number.isNaN(readAt) || now.getTime() - readAt > limit;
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

const outcomeOf = (error: unknown): Failure["outcome"] => (error instanceof LedgerReadFailure ? error.outcome : ledgerFailureOutcome(error));

const classify = (error: unknown): Failure => ({ outcome: outcomeOf(error), message: messageOf(error) });

/** The ledger of one Account, without the Account ID. Every organizer gives this format. */
type LedgerRead = ActiveNowLedgerRead;

/** Reads the ActiveNow ledger on the session of the Sessions step when there is one. Otherwise it logs in once. */
async function readActiveNow(deps: LedgerStepDeps, target: ActivityTarget): Promise<LedgerRead> {
  const { account, child } = target;
  const shared = deps.run.sessions.get(account.id);
  if (shared) return readActiveNowLedger(shared.http, account.origin, null, account.group ?? child.name, { panel: shared.panel });
  return readActiveNowLedger(createHttp(deps.runtime), account.origin, await loginOf(deps.runtime, account), account.group ?? child.name);
}

/** The readers of one run. The Edusky reader keeps its login reads, so Accounts of one login read once. */
interface Readers {
  edusky: EduskyLedgerReader;
  organizers: OrganizerRun;
}

function readersOf(deps: LedgerStepDeps): Readers {
  const organizers = deps.organizers ?? newOrganizerRun();
  const edusky = deps.targets.filter(({ account }) => account.service === "edusky");
  return { edusky: createEduskyLedgerReader(deps.runtime, edusky, organizers), organizers };
}

function readOne(deps: LedgerStepDeps, readers: Readers, target: ActivityTarget): Promise<LedgerRead> {
  switch (target.account.service) {
    case "edusky":
      return readers.edusky.read(target);
    case "mondo":
      return readMondoLedger(deps.runtime, target, readers.organizers.mondo.get(target.account.id));
    default:
      return readActiveNow(deps, target);
  }
}

const loginKey = (target: ActivityTarget): string => `${target.account.service}|${target.account.origin}|${target.account.login_secret}`;

/**
 * Reads the ledger of each due ActiveNow, Edusky and Mondo Account and saves it in the Journal. A failed read
 * saves only a `LedgerChecked` event with the outcome. A block stops all later reads of the same service in the
 * run. A login redirect stops the later reads of the same login. It sends no Telegram message and logs no
 * ledger value.
 */
export async function runLedgerStep(deps: LedgerStepDeps): Promise<LedgerSummary> {
  const heads = await readCheckHeads(deps, deps.targets);
  const now = deps.runtime.now();
  const due = deps.targets.filter((target) => isLedgerDue(headOfAccount(heads, target), now));
  const summary: LedgerSummary = { accounts: deps.targets.length, due: due.length, read: 0, changed: 0, failed: 0, partialFailures: [] };
  if (due.length > 0 && (await mayRead(deps, due))) await readDue(deps, due, heads, summary);
  deps.runtime.log("info", formatLedgerSummary(summary));
  return summary;
}

/** The services of the targets, each once, in the order of the targets. */
const servicesOf = (targets: readonly ActivityTarget[]): string[] => [...new Set(targets.map(({ account }) => account.service))];

/** False, with a log line, when no request may go out. */
async function mayRead(deps: LedgerStepDeps, due: readonly ActivityTarget[]): Promise<boolean> {
  if (await belowReserve(deps.budget, deps.fetchReserve)) {
    deps.runtime.log("warn", formatReserveSkip(servicesOf(due).map((service) => `${service} ledger`)));
    return false;
  }
  return true;
}

/** What stops the later reads of the run: a block stops one service, a login redirect stops one login. */
interface Stops {
  blocked: Set<string>;
  logins: Set<string>;
}

/** The outcome that stopped the reads of the target, or undefined when nothing stops it. */
function stopOutcome(stops: Stops, target: ActivityTarget): string | undefined {
  if (stops.blocked.has(target.account.service)) return "block";
  return stops.logins.has(loginKey(target)) ? "login_redirect" : undefined;
}

function noteStop(stops: Stops, target: ActivityTarget, failure: Failure | null): void {
  if (failure?.outcome === "block") stops.blocked.add(target.account.service);
  if (failure?.outcome === "login_redirect") stops.logins.add(loginKey(target));
}

/** The stops that the run has at the start: a block page of the ActiveNow Sessions step. */
function initialStops(deps: LedgerStepDeps, due: readonly ActivityTarget[]): Stops {
  const stops: Stops = { blocked: new Set(), logins: new Set() };
  if (deps.run.blocked && due.some(({ account }) => account.service === "activenow")) {
    deps.runtime.log("warn", "ledger: skipped activenow, blocked this network in this run");
    stops.blocked.add("activenow");
  }
  return stops;
}

async function readDue(deps: LedgerStepDeps, due: readonly ActivityTarget[], heads: CheckHeads, summary: LedgerSummary): Promise<void> {
  const stops = initialStops(deps, due);
  const readers = readersOf(deps);
  for (const target of due) {
    const stopped = stopOutcome(stops, target);
    if (stopped !== undefined) summary.partialFailures.push(ledgerFailure(target, stopped));
    else noteStop(stops, target, await readAndSave(deps, readers, target, headOfAccount(heads, target) ?? null, summary));
  }
}

/** Saves the shape record of an unknown Edusky row in the package storage. A fault of this storage is logged and does not stop the run. */
async function recordShape(deps: LedgerStepDeps, accountId: string, error: unknown): Promise<void> {
  if (!deps.diagnostics || !(error instanceof ShapeFailure)) return;
  try {
    await saveShape(deps.diagnostics, { at: deps.runtime.now().toISOString(), accountId, shape: error.shape });
  } catch {
    deps.runtime.log("warn", "ledger: could not save the shape diagnostics");
  }
}

/** Reads and saves one Account. Returns the failure when the read failed. A storage error is not caught. */
async function readAndSave(deps: LedgerStepDeps, readers: Readers, target: ActivityTarget, checkHead: JournalEvent | null, summary: LedgerSummary): Promise<Failure | null> {
  const { account } = target;
  let read: LedgerRead;
  try {
    read = await readOne(deps, readers, target);
  } catch (error) {
    const failure = classify(error);
    await recordShape(deps, account.id, error);
    if (failure.outcome === "error") deps.runtime.log("warn", `ledger: read failed: ${failure.message}`);
    await appendLedgerFailure(deps.storage, deps.familyId, { account, outcome: failure.outcome, error: failure.message, now: deps.runtime.now(), checkHead });
    summary.failed += 1;
    summary.partialFailures.push(ledgerFailure(target, failure.outcome));
    return failure;
  }
  const count = await appendLedger(deps.storage, deps.familyId, { account, snapshot: { ...read, accountId: account.id }, now: deps.runtime.now(), checkHead });
  summary.read += 1;
  if (count > 1) summary.changed += 1;
  return null;
}
