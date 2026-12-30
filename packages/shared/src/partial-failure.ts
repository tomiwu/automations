import { isFetchCapError } from "./fetch-budget.ts";

/**
 * One part of a scheduled run that did not succeed. It holds names and codes only: no account ID, no child name,
 * no URL and no error text.
 */
export interface PartialFailure {
  /** The part of the run, for example `timetable`, `grades`, `ledger` or `deliver`. */
  part: string;
  /** The service of the part, for example `librus`, `edusky` or `telegram`. */
  service: string;
  /** A code, for example `error`, `login_rejected`, `timeout`, `block` or `fetch_cap`. */
  outcome: string;
}

/** The result of a scheduled entry. `ok: false` means that at least one part failed and the saved data stays. */
export type ScheduledResult = { ok: true } | { ok: false; partialFailures: PartialFailure[] };

/** `{ ok: true }` when no part failed, else `{ ok: false, partialFailures }`. */
export function scheduledResult(partialFailures: readonly PartialFailure[]): ScheduledResult {
  return partialFailures.length === 0 ? { ok: true } : { ok: false, partialFailures: [...partialFailures] };
}

/** The outcome code of an error text. It never returns a part of the text. */
export function failureOutcome(message: string): string {
  if (message.includes("login rejected")) return "login_rejected";
  if (/timed out|timeout/i.test(message)) return "timeout";
  return isFetchCapError(message) ? "fetch_cap" : "error";
}

/** Keeps the first entry of each `part` and `service` pair. */
export function dedupeParts(failures: readonly PartialFailure[]): PartialFailure[] {
  const seen = new Set<string>();
  return failures.filter((failure) => {
    const key = `${failure.part}|${failure.service}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * The text of the one `error` log line of a run with partial failures, for example `partial failure: 3 of 6 ledgers not read`.
 * Parts named `ledger` are counted against `ledgerTotal`; the others are counted as `parts not ok`.
 * It holds counts only.
 */
export function formatPartialSummary(failures: readonly PartialFailure[], ledgerTotal = 0): string {
  const ledgers = failures.filter((failure) => failure.part === "ledger").length;
  const others = failures.length - ledgers;
  const pieces = [
    ...(ledgers > 0 ? [`${ledgers} of ${Math.max(ledgerTotal, ledgers)} ledgers not read`] : []),
    ...(others > 0 ? [`parts not ok: ${others}`] : []),
  ];
  return `partial failure: ${pieces.join("; ")}`;
}
