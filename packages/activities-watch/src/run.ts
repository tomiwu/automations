import {
  belowReserve,
  failureOutcome,
  formatPartialSummary,
  formatReserveSkip,
  isFetchCapError,
  localDate,
  t,
  type Config,
  type FetchBudget,
  type FetchCounter,
  type PartialFailure,
  type Runtime,
} from "@automations/shared";
import type { StorageAdapter } from "@automations/librus-data";
import { deliverPending, type Messenger } from "@tomiwu/librus-watch";
import { newActiveNowRun, type ActiveNowOptions, type ActiveNowRun } from "./activenow-source.ts";
import { runWatcher } from "./engine.ts";
import { newOrganizerRun, type OrganizerRun } from "./organizer-run.ts";
import { runLedgerStep } from "./ledger-step.ts";
import { appendSessionsJournal, type AccountSessions } from "./journal-sessions.ts";
import type { Session } from "./sessions.ts";
import { createSource, type CreateSource } from "./source.ts";
import { activityTargets, type ActivityTarget } from "./targets.ts";

const FAILURE_DETAIL_MAX = 300;

export interface RunDeps {
  runtime: Runtime;
  storage: StorageAdapter;
  messenger: Messenger;
  familyId: string;
  /** Makes the source of one Account. The default reads the app. The tests replace it. */
  createSource?: CreateSource;
  /** The cache of the ActiveNow Sessions. */
  activeNow?: ActiveNowOptions;
  /** Counts the fetches of the run, for the weekly ledger. */
  counter?: FetchCounter;
  /** The weekly fetch ledger. Below the reserve, ActiveNow uses its cache and does not fetch again. */
  budget?: FetchBudget;
  /** Fetches to keep free in the week. The default is 150. */
  fetchReserve?: number;
}

/** The time between two ActiveNow fetches when the budget is below the reserve: one week. */
export const RESERVE_ACTIVENOW_TTL_MS = 7 * 24 * 60 * 60 * 1000;

/** Below the reserve, the ActiveNow refresh is optional: a cached Account is not fetched again. */
export async function withReserve(deps: RunDeps): Promise<RunDeps> {
  if (!deps.activeNow?.store || !(await belowReserve(deps.budget, deps.fetchReserve))) return deps;
  deps.runtime.log("warn", formatReserveSkip(["activenow refresh"]));
  return { ...deps, activeNow: { ...deps.activeNow, ttlMs: RESERVE_ACTIVENOW_TTL_MS } };
}

/** Adds the fetches of the run to the ledger, and marks the day when a fetch failed on the plan limit. */
async function recordFetches(deps: RunDeps, failures: readonly string[]): Promise<void> {
  if (!deps.budget || !deps.counter) return;
  try {
    await deps.budget.record(deps.counter.count().total, failures.some(isFetchCapError));
  } catch (error) {
    deps.runtime.log("warn", `fetch ledger: ${messageOf(error)}`);
  }
}

/** Returns the scope of the Items of one Account. */
export const scopeOf = (target: ActivityTarget): string => `${target.account.service}:${target.account.id}`;

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function failureReason(message: string): string {
  const detail = message.replace(/\{\{\s*secret[^}]*\}\}/gi, "[secret]").replace(/\s+/g, " ").trim();
  return detail.length > FAILURE_DETAIL_MAX ? `${detail.slice(0, FAILURE_DETAIL_MAX - 1)}…` : detail;
}

/** Queues one failure Notification for each Recipient of the Child. The key has the day, so it is sent once a day. */
async function notifyFailure(deps: RunDeps, target: ActivityTarget, message: string, day: string): Promise<void> {
  const login = message.includes("login rejected");
  for (const recipient of target.recipients) {
    const params = { child: target.child.name, reason: failureReason(message) };
    await deps.storage.enqueueNotification({
      key: `failure:${target.account.id}:${day}:${recipient.telegram_chat_id}`,
      familyId: deps.familyId,
      chatId: recipient.telegram_chat_id,
      text: t(recipient.language, login ? "error.login" : "error.fetch", params),
    });
  }
}

/** The result of one Account: the Sessions it read, or the failure text with its partial failure. */
type TargetResult = { sessions: Session[]; failure?: undefined } | { failure: string; partial: PartialFailure; sessions?: undefined };

/** The failure texts of one step of a run, and its structured partial failures. */
interface StepResult {
  failures: string[];
  partialFailures: PartialFailure[];
}

const OK: StepResult = { failures: [], partialFailures: [] };

/** A fault of a storage or delivery step. The text goes to `failures`; the partial failure holds the part, the service and a code. */
const stepFault = (part: string, service: string, error: unknown): StepResult => ({
  failures: [`${part}: ${messageOf(error)}`],
  partialFailures: [{ part, service, outcome: "error" }],
});

async function runTarget(deps: RunDeps, config: Config, target: ActivityTarget, organizers: OrganizerRun): Promise<TargetResult> {
  const { runtime } = deps;
  const timezone = config.family.timezone;
  const source = (deps.createSource ?? createSource(runtime, deps.activeNow, organizers))(target, timezone);
  try {
    const sessions = await runWatcher({
      familyId: deps.familyId,
      child: target.child,
      recipients: target.recipients,
      scope: scopeOf(target),
      storage: deps.storage,
      source,
      now: runtime.now(),
      timezone,
    });
    runtime.log("info", `account ${target.account.id}: ok`);
    return { sessions };
  } catch (error) {
    runtime.log("info", `account ${target.account.id}: fail`);
    await notifyFailure(deps, target, messageOf(error), localDate(runtime.now(), timezone));
    const partial = { part: "sessions", service: target.account.service, outcome: failureOutcome(messageOf(error)) };
    return { failure: `${target.child.name} ${target.account.service}: ${messageOf(error)}`, partial };
  }
}

/** Appends the Journal events once for all Accounts. */
async function journalStep(deps: RunDeps, config: Config, accounts: AccountSessions[]): Promise<StepResult> {
  try {
    await appendSessionsJournal({
      storage: deps.storage,
      familyId: deps.familyId,
      accounts,
      timezone: config.family.timezone,
      now: deps.runtime.now(),
      log: (message) => deps.runtime.log("info", message),
    });
    return OK;
  } catch (error) {
    return stepFault("journal", "supabase", error);
  }
}

/** The ledger step: the failed and stopped reads are partial failures, a storage error is a failure text. */
interface LedgerResult extends StepResult {
  /** The number of ledgers of the run, for the summary line. */
  accounts: number;
}

/** Reads the ledgers after the Sessions step. A failed read is saved as an outcome and is a partial failure. */
async function ledgerStep(deps: RunDeps, targets: ActivityTarget[], run: ActiveNowRun, organizers: OrganizerRun): Promise<LedgerResult> {
  try {
    const summary = await runLedgerStep({ runtime: deps.runtime, storage: deps.storage, familyId: deps.familyId, targets, run, organizers, budget: deps.budget, fetchReserve: deps.fetchReserve });
    return { failures: [], partialFailures: summary.partialFailures, accounts: summary.accounts };
  } catch (error) {
    return { ...stepFault("ledger", "supabase", error), accounts: targets.length };
  }
}

async function deliverStep(deps: RunDeps, config: Config): Promise<StepResult> {
  try {
    await deliverPending({
      storage: deps.storage,
      familyId: deps.familyId,
      messenger: deps.messenger,
      chatIds: config.recipients.map((recipient) => recipient.telegram_chat_id),
      log: (message) => deps.runtime.log("info", message),
    });
    return OK;
  } catch (error) {
    return stepFault("deliver", "telegram", error);
  }
}

/** The failure texts of a run and its structured partial failures. */
export interface RunReport {
  failures: string[];
  partialFailures: PartialFailure[];
}

/** The Sessions step of all targets. */
async function sessionsStep(deps: RunDeps, config: Config, targets: ActivityTarget[], organizers: OrganizerRun): Promise<StepResult & { read: AccountSessions[] }> {
  const result: StepResult & { read: AccountSessions[] } = { failures: [], partialFailures: [], read: [] };
  for (const target of targets) {
    const one = await runTarget(deps, config, target, organizers);
    if (one.failure === undefined) result.read.push({ target, sessions: one.sessions });
    else {
      result.failures.push(one.failure);
      result.partialFailures.push(one.partial);
    }
  }
  return result;
}

/**
 * Runs one scheduled pass. It loads the config from storage, runs the Watcher of each ActiveNow and
 * Edusky Account, saves the ActiveNow, Edusky and Mondo ledgers in the Journal, and delivers the Outbox. A bad Account gives one error and the other Accounts still
 * run. Returns all failure texts and the partial failures (part, service, outcome). A failed or stopped ledger read
 * is a partial failure but gives no failure text: the Journal stores its outcome. With a partial failure the run
 * logs one `error` line with the counts.
 */
export async function runActivitiesWatchReport(input: RunDeps): Promise<RunReport> {
  const run = newActiveNowRun();
  const organizers = newOrganizerRun();
  const deps = await withReserve({ ...input, activeNow: { ...input.activeNow, run } });
  const config = await deps.storage.loadConfig(deps.familyId);
  const { targets, errors } = activityTargets(config);
  const sessions = await sessionsStep(deps, config, targets, organizers);
  const steps = [sessions, await journalStep(deps, config, sessions.read)];
  const ledger = await ledgerStep(deps, targets, run, organizers);
  steps.push(ledger, await deliverStep(deps, config));
  const failures = [...errors, ...steps.flatMap((step) => step.failures)];
  const partialFailures = [...errors.map(() => ({ part: "account", service: "config", outcome: "invalid" })), ...steps.flatMap((step) => step.partialFailures)];
  for (const failure of failures) deps.runtime.log("error", failureReason(failure));
  if (partialFailures.length > 0) deps.runtime.log("error", formatPartialSummary(partialFailures, ledger.accounts));
  await recordFetches(deps, failures);
  return { failures, partialFailures };
}

/** Like `runActivitiesWatchReport`, but returns only the failure texts. */
export async function runActivitiesWatch(input: RunDeps): Promise<string[]> {
  return (await runActivitiesWatchReport(input)).failures;
}
