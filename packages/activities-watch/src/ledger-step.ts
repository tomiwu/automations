import { ledgerCheckStream } from "@automations/librus-data";
import type { JournalEvent, LedgerCheckOutcome, StorageAdapter } from "@automations/librus-data";
import { belowReserve, formatReserveSkip, type FetchBudget, type Runtime } from "@automations/shared";
import { ledgerFailureOutcome, readActiveNowLedger, type ActiveNowLedgerRead } from "./activenow-ledger.ts";
import { loginOf, messageOf, type ActiveNowRun } from "./activenow-source.ts";
import { createEduskyLedgerReader, type EduskyLedgerReader } from "./edusky-ledger.ts";
import { createHttp } from "./http.ts";
import { appendLedger, appendLedgerFailure } from "./ledger-journal.ts";
import { LedgerReadFailure, diagnosticsOf, isDeterministicFailure } from "./ledger-failure.ts";
import { DEPLOYMENT_ID } from "./deployment-id.ts";
import { failureStateOf, nextFailureState, pauseDecision, resumeReason, signatureOf } from "./ledger-pause.ts";
import { readMondoLedger } from "./mondo-ledger.ts";
import { newOrganizerRun, type OrganizerRun } from "./organizer-run.ts";
import type { ActivityTarget } from "./targets.ts";

/** The ledger of an Account is due when its last attempt is older than this. Two runs a day give one attempt a day. */
export const LEDGER_DUE_AFTER_MS = 20 * 60 * 60 * 1000;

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
  /** The identifier of the deployed package. A paused Account resumes when it changes. */
  deploymentId?: string;
}

export interface LedgerSummary {
  accounts: number;
  due: number;
  read: number;
  changed: number;
  failed: number;
  /** Accounts that got no request because they are paused. They are not in `due`. */
  paused: number;
}

export const formatLedgerSummary = (s: LedgerSummary): string =>
  `ledger: accounts=${s.accounts} due=${s.due} read=${s.read} changed=${s.changed} failed=${s.failed} paused=${s.paused}`;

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
  /** True when the same read gives the same failure again. */
  deterministic: boolean;
  /** Redacted notes about the answer, for the log. */
  diagnostics: string[];
}

const outcomeOf = (error: unknown): Failure["outcome"] => (error instanceof LedgerReadFailure ? error.outcome : ledgerFailureOutcome(error));

const classify = (error: unknown): Failure => ({
  outcome: outcomeOf(error),
  message: messageOf(error),
  deterministic: isDeterministicFailure(error) || outcomeOf(error) === "block",
  diagnostics: diagnosticsOf(error),
});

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
 * saves only a `LedgerChecked` event with the outcome and the failure count. Two identical deterministic
 * failures pause the Account: it gets no request until a new deployment or seven days later. A block stops all
 * later reads of the same service in the run. A login redirect stops the later reads of the same login. It
 * sends no Telegram message and logs no ledger value.
 */
export async function runLedgerStep(deps: LedgerStepDeps): Promise<LedgerSummary> {
  const heads = await readCheckHeads(deps, deps.targets);
  const { due, paused } = planReads(deps, heads);
  const summary: LedgerSummary = { accounts: deps.targets.length, due: due.length, read: 0, changed: 0, failed: 0, paused: paused.length };
  if (due.length > 0 && (await mayRead(deps, due))) await readDue(deps, due, heads, summary);
  deps.runtime.log("info", formatLedgerSummary(summary));
  return summary;
}

const deploymentOf = (deps: LedgerStepDeps): string => deps.deploymentId ?? DEPLOYMENT_ID;

/** Splits the targets into the ones to read now and the paused ones. A paused Account that must resume is due now. */
function planReads(deps: LedgerStepDeps, heads: CheckHeads): { due: ActivityTarget[]; paused: ActivityTarget[] } {
  const now = deps.runtime.now();
  const due: ActivityTarget[] = [];
  const paused: ActivityTarget[] = [];
  for (const target of deps.targets) {
    const head = headOfAccount(heads, target);
    const state = failureStateOf(head);
    const decision = pauseDecision(state, now, deploymentOf(deps));
    if (decision === "paused") {
      deps.runtime.log("info", `ledger: paused ${target.account.service} account ${target.account.id}, no request until a new deployment or 7 days`);
      paused.push(target);
    } else if (decision === "resume") {
      deps.runtime.log("info", `ledger: resuming ${target.account.service} account ${target.account.id} (${resumeReason(state, deploymentOf(deps))})`);
      due.push(target);
    } else if (isLedgerDue(head, now)) due.push(target);
  }
  return { due, paused };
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

const isStopped = (stops: Stops, target: ActivityTarget): boolean => stops.blocked.has(target.account.service) || stops.logins.has(loginKey(target));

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
    if (isStopped(stops, target)) continue;
    noteStop(stops, target, await readAndSave(deps, readers, target, headOfAccount(heads, target) ?? null, summary));
  }
}

/** The log lines of a failed read: the message of an unknown error, and the redacted notes in a line of their own. */
function logFailure(deps: LedgerStepDeps, target: ActivityTarget, failure: Failure): void {
  if (failure.outcome === "error") deps.runtime.log("warn", `ledger: read failed: ${failure.message}`);
  if (failure.diagnostics.length > 0) deps.runtime.log("warn", `ledger diagnostics ${target.account.service}: ${failure.message} | ${failure.diagnostics.join(" | ")}`);
}

/** Saves the failed read with its count, and the pause after the second identical deterministic failure. */
async function saveFailure(deps: LedgerStepDeps, target: ActivityTarget, failure: Failure, checkHead: JournalEvent | null): Promise<void> {
  const { account } = target;
  const now = deps.runtime.now();
  const signal = { signature: signatureOf(failure.outcome, failure.message), deterministic: failure.deterministic };
  const state = nextFailureState(failureStateOf(checkHead ?? undefined), signal, now, deploymentOf(deps));
  if (state.pause) deps.runtime.log("warn", `ledger: pausing ${account.service} account ${account.id} after ${state.failure?.count ?? 0} identical failures`);
  await appendLedgerFailure(deps.storage, deps.familyId, { account, outcome: failure.outcome, error: failure.message, state, now, checkHead });
}

/** Reads and saves one Account. Returns the failure when the read failed. A storage error is not caught. */
async function readAndSave(deps: LedgerStepDeps, readers: Readers, target: ActivityTarget, checkHead: JournalEvent | null, summary: LedgerSummary): Promise<Failure | null> {
  const { account } = target;
  let read: LedgerRead;
  try {
    read = await readOne(deps, readers, target);
  } catch (error) {
    const failure = classify(error);
    logFailure(deps, target, failure);
    await saveFailure(deps, target, failure, checkHead);
    summary.failed += 1;
    return failure;
  }
  const count = await appendLedger(deps.storage, deps.familyId, { account, snapshot: { ...read, accountId: account.id }, now: deps.runtime.now(), checkHead });
  summary.read += 1;
  if (count > 1) summary.changed += 1;
  return null;
}
