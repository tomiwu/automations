import {
  DEFAULT_FETCH_RESERVE,
  belowReserve,
  dedupeParts,
  formatPartialSummary,
  formatFetchCount,
  formatReserveSkip,
  isFetchCapError,
  localDate,
  validateConfig,
  type PartialFailure,
  type Account,
  type Child,
  type Config,
  type FetchBudget,
  type FetchCounter,
  type RawConfig,
  type Recipient,
  type Runtime,
} from "@automations/shared";
import type { StorageAdapter } from "@automations/librus-data";
import { deliverPending, redactSecretPlaceholders, type Messenger } from "./deliver.ts";
import { checkChild, WATCHERS_IN_ORDER, type ChildCheck } from "./engine.ts";
import { appendLibrusJournalReport } from "./journal-librus.ts";
import { formatAccountError, formatLoginError } from "./format.ts";
import { nameOptionsFor, type NameStore } from "./names-cache.ts";
import { runMorningReport, type AfterSchool } from "./morning-report.ts";
import { createLibrusSource } from "./source.ts";
import type { HomeworkItem, LibrusSource, WatcherName } from "./types.ts";

const FAILURE_DETAIL_MAX = 300;

export interface RunDeps {
  runtime: Runtime;
  storage: StorageAdapter;
  messenger: Messenger;
  familyId: string;
  /** Makes the source of one Account. The default reads Librus. The tests replace it. */
  createSource?: (account: Account, timezone: string) => LibrusSource;
  afterSchool?: AfterSchool;
  /** Keeps the Librus names between runs (7 days). Without it each run fetches the names again. */
  nameStore?: NameStore;
  /** Counts the fetches of the run. With it the run logs `fetches total=N <host>=n` at the end. */
  counter?: FetchCounter;
  /** The weekly fetch ledger. Below the reserve, the run skips the optional Watchers. */
  budget?: FetchBudget;
  /** Fetches to keep free in the week. The default is 150. */
  fetchReserve?: number;
  /** The wait before the second Librus login attempt. Tests replace it, so they do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * The Watchers that a run skips when the fetch budget is below the reserve. The others feed the Journal,
 * the calendars and the Morning report, so they always run.
 */
export const OPTIONAL_WATCHERS: readonly WatcherName[] = ["grades", "messages", "announcements", "trips", "absences", "meetings"];

/** The Watchers of this run. Below the reserve, it logs one line with the skipped Watchers. */
export async function watchersFor(deps: RunDeps): Promise<readonly WatcherName[]> {
  if (!(await belowReserve(deps.budget, deps.fetchReserve))) return WATCHERS_IN_ORDER;
  deps.runtime.log("warn", formatReserveSkip(OPTIONAL_WATCHERS));
  return WATCHERS_IN_ORDER.filter((watcher) => !OPTIONAL_WATCHERS.includes(watcher));
}

/**
 * Returns false when the weekly ledger has no room for another fetch in this run. Each call uses the current
 * fetch count, so attachment downloads stop before the plan limit without an extra fetch.
 */
export function createChargeFetch(remainingAtStart: number, countTotal: () => number, startTotal: number): () => boolean {
  return () => remainingAtStart > countTotal() - startTotal;
}

/**
 * Tells the Librus session if it may retry the login after a timeout. The retry is allowed only when the fetches that stay
 * in the week, after all fetches of this run so far, are not below the reserve. Without a budget there is no check.
 */
export function loginRetryAllowed(deps: RunDeps): (() => Promise<boolean>) | undefined {
  const { budget, counter } = deps;
  if (!budget) return undefined;
  return async () => (await budget.remaining()) - (counter?.count().total ?? 0) >= (deps.fetchReserve ?? DEFAULT_FETCH_RESERVE);
}

/** Adds the fetches of the run to the ledger, and marks the day when a fetch failed on the plan limit. */
async function recordFetches(deps: RunDeps, failures: readonly string[]): Promise<void> {
  if (!deps.budget || !deps.counter) return;
  try {
    await deps.budget.record(deps.counter.count().total, failures.some(isFetchCapError));
  } catch (error) {
    deps.runtime.log("warn", `fetch ledger: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** One Librus Account with its Child and the Recipients of that Child. */
export interface LibrusTarget {
  account: Account;
  child: Child;
  recipients: Recipient[];
}

/** Returns the enabled Librus Accounts of the Children with `has_librus`. A bad Account gives one error. */
export function librusTargets(config: Config): { targets: LibrusTarget[]; errors: string[] } {
  const validation = validateConfig(config as unknown as RawConfig);
  const targets: LibrusTarget[] = [];
  for (const account of validation.accounts.filter((a) => a.service === "librus")) {
    const child = config.children.find((c) => c.id === account.child_id);
    if (!child?.has_librus) continue;
    const recipients = validation.recipients.filter((r) => r.child_ids.includes(child.id));
    targets.push({ account, child, recipients });
  }
  return { targets, errors: validation.errors.map((error) => error.message) };
}

function failureText(failures: string[]): { login: boolean; reason: string } {
  const login = failures.some((failure) => failure.includes("login rejected"));
  const detail = redactSecretPlaceholders(failures.join("; ")).replace(/\s+/g, " ").trim();
  const reason = detail.length > FAILURE_DETAIL_MAX ? `${detail.slice(0, FAILURE_DETAIL_MAX - 1)}…` : detail;
  return { login, reason };
}

/** Queues one failure Notification for each Recipient of the Child. The key has the day, so it is sent once a day. */
async function notifyFailure(deps: RunDeps, target: LibrusTarget, failures: string[], day: string): Promise<void> {
  const { login, reason } = failureText(failures);
  const entries = target.recipients.map((recipient) => {
    const context = { language: recipient.language, child: target.child.name };
    return {
      key: `failure:${target.account.id}:${day}:${recipient.telegram_chat_id}`,
      familyId: deps.familyId,
      chatId: recipient.telegram_chat_id,
      text: login ? formatLoginError(context) : formatAccountError(context, reason),
    };
  });
  await deps.storage.enqueueNotifications(entries);
}

/** What one step of a run gives: the failure texts and the structured partial failures. */
interface StepResult {
  failures: string[];
  partialFailures: PartialFailure[];
}

const librusPart = (part: string): PartialFailure => ({ part, service: "librus", outcome: "error" });

/** Appends the Journal events. A failed timetable is a partial failure, even when the Journal pass succeeded. */
async function journalStep(
  deps: RunDeps,
  config: Config,
  target: LibrusTarget,
  source: LibrusSource,
  homework: HomeworkItem[] | undefined,
  log: (message: string) => void,
): Promise<StepResult> {
  try {
    const { failedParts } = await appendLibrusJournalReport({
      storage: deps.storage,
      familyId: deps.familyId,
      childId: target.child.id,
      source,
      timezone: config.family.timezone,
      now: deps.runtime.now(),
      homework,
      log,
    });
    return { failures: [], partialFailures: failedParts.map(librusPart) };
  } catch (error) {
    const failure: PartialFailure = { part: "journal", service: "supabase", outcome: "error" };
    return { failures: [`journal: ${error instanceof Error ? error.message : String(error)}`], partialFailures: [failure] };
  }
}

function sourceForTarget(deps: RunDeps, target: LibrusTarget, timezone: string): LibrusSource {
  return (
    deps.createSource?.(target.account, timezone) ??
    createLibrusSource(deps.runtime, target.account, {
      timezone,
      names: nameOptionsFor(deps.nameStore, target.account.id),
      allowLoginRetry: loginRetryAllowed(deps),
      sleep: deps.sleep,
    })
  );
}

async function chargeFetchForRun(deps: RunDeps): Promise<(() => boolean) | undefined> {
  if (!deps.budget || !deps.counter) return undefined;
  const startTotal = deps.counter.count().total;
  return createChargeFetch(await deps.budget.remaining(), () => deps.counter!.count().total, startTotal);
}

async function morningReportStep(
  deps: RunDeps,
  target: LibrusTarget,
  source: LibrusSource,
  timezone: string,
  log: (message: string) => void,
): Promise<void> {
  try {
    await runMorningReport({
      storage: deps.storage,
      familyId: deps.familyId,
      child: target.child,
      recipients: target.recipients,
      source,
      timezone,
      now: deps.runtime.now(),
      afterSchool: deps.afterSchool,
      log,
    });
  } catch (error) {
    deps.runtime.log("warn", `morning report failed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function runTarget(deps: RunDeps, config: Config, target: LibrusTarget, watchers: readonly WatcherName[]): Promise<StepResult> {
  const { runtime, storage, familyId } = deps;
  const timezone = config.family.timezone;
  const source = sourceForTarget(deps, target, timezone);
  const log = (message: string) => runtime.log("info", `account ${target.account.id}: ${message}`);
  const chargeFetch = await chargeFetchForRun(deps);
  const check: ChildCheck = { familyId, child: target.child, recipients: target.recipients, storage, source, log, chargeFetch };
  const { failures, partialFailures, homework } = await checkChild(check, watchers);
  const journal = await journalStep(deps, config, target, source, homework, log);
  failures.push(...journal.failures);
  if (failures.length > 0) await notifyFailure(deps, target, failures, localDate(runtime.now(), timezone));
  await morningReportStep(deps, target, source, timezone, log);
  return {
    failures: failures.map((failure) => `${target.child.name}: ${failure}`),
    partialFailures: dedupeParts([...partialFailures, ...journal.partialFailures]),
  };
}

/** Delivers the Outbox to the Recipients. Returns the failure text, or no text. */
async function deliverAll(deps: RunDeps, config: Config): Promise<StepResult> {
  try {
    await deliverPending({
      storage: deps.storage,
      familyId: deps.familyId,
      messenger: deps.messenger,
      chatIds: config.recipients.map((recipient) => recipient.telegram_chat_id),
      log: (message) => deps.runtime.log("info", message),
    });
    return { failures: [], partialFailures: [] };
  } catch (error) {
    const failure: PartialFailure = { part: "deliver", service: "telegram", outcome: "error" };
    return { failures: [`deliver: ${error instanceof Error ? error.message : String(error)}`], partialFailures: [failure] };
  }
}

/** The failure texts of a run and its structured partial failures. */
export interface RunReport {
  failures: string[];
  partialFailures: PartialFailure[];
}

/** One partial failure for each bad Account of the config. The Account ID stays out. */
const configFailure = (): PartialFailure => ({ part: "account", service: "config", outcome: "invalid" });

/** Joins the steps of a run into one report. */
function joinSteps(first: RunReport, steps: readonly StepResult[]): RunReport {
  return {
    failures: [...first.failures, ...steps.flatMap((step) => step.failures)],
    partialFailures: [...first.partialFailures, ...steps.flatMap((step) => step.partialFailures)],
  };
}

/** Logs each failure, and one `error` line with the counts when a part failed. */
function logReport(deps: RunDeps, report: RunReport): void {
  for (const failure of report.failures) deps.runtime.log("error", redactSecretPlaceholders(failure));
  if (report.partialFailures.length > 0) deps.runtime.log("error", formatPartialSummary(report.partialFailures));
  if (deps.counter) deps.runtime.log("info", formatFetchCount(deps.counter.count()));
}

/**
 * Runs one scheduled pass. It loads the config from storage, runs the Watchers of each Librus Account,
 * queues the Morning report on report runs, and delivers the Outbox. A bad Account gives one error and the
 * other Accounts still run. Returns all failure texts and the partial failures (part, service, outcome).
 * A failed timetable is a partial failure but gives no failure text: the Journal stores the failed check.
 * With a partial failure the run logs one `error` line with the count.
 */
export async function runLibrusWatchReport(deps: RunDeps): Promise<RunReport> {
  const config = await deps.storage.loadConfig(deps.familyId);
  const { targets, errors } = librusTargets(config);
  const watchers = await watchersFor(deps);
  const steps: StepResult[] = [];
  for (const target of targets) steps.push(await runTarget(deps, config, target, watchers));
  steps.push(await deliverAll(deps, config));
  const report = joinSteps({ failures: errors, partialFailures: errors.map(configFailure) }, steps);
  logReport(deps, report);
  await recordFetches(deps, report.failures);
  return report;
}

/** Like `runLibrusWatchReport`, but returns only the failure texts. */
export async function runLibrusWatch(deps: RunDeps): Promise<string[]> {
  return (await runLibrusWatchReport(deps)).failures;
}
