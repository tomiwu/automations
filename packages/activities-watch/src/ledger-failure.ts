import type { LedgerCheckOutcome } from "@automations/librus-data";
import { errorStatus } from "./billing-probe-common.ts";
import type { ActivityTarget } from "./targets.ts";

export type LedgerFailureOutcome = Exclude<LedgerCheckOutcome, "ok">;

/**
 * A failed ledger read with its outcome. The message holds no secret and no page value. `deterministic` is true
 * when the same input gives the same failure again (a parser error, HTTP 403). A network error, a timeout,
 * HTTP 429 and HTTP 5xx are not deterministic.
 */
export class LedgerReadFailure extends Error {
  readonly outcome: LedgerFailureOutcome;
  readonly deterministic: boolean;

  constructor(outcome: LedgerFailureOutcome, message: string, deterministic = false) {
    super(message);
    this.name = "LedgerReadFailure";
    this.outcome = outcome;
    this.deterministic = deterministic;
  }
}

/** A parser error: the answer arrived, but its content is not what the parser accepts. The message holds no page value. */
export class LedgerParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "LedgerParseError";
  }
}

/** A request that got an HTTP status that the reader does not accept. */
export class HttpStatusError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = "HttpStatusError";
    this.status = status;
  }
}

/** Statuses that can change with no change on our side: a login that expired, a timeout, a rate limit. */
const TRANSIENT_CLIENT_STATUS = new Set([401, 408, 429]);

/** True for HTTP 4xx, but not for 401, 408 and 429. HTTP 403 is deterministic. HTTP 5xx is not. */
export const isDeterministicStatus = (status: number): boolean => status >= 400 && status < 500 && !TRANSIENT_CLIENT_STATUS.has(status);

/** True when the same read gives the same failure again. Anything that is not known as deterministic is not. */
export function isDeterministicFailure(error: unknown): boolean {
  if (error instanceof LedgerReadFailure) return error.deterministic;
  if (error instanceof HttpStatusError) return isDeterministicStatus(error.status);
  return error instanceof LedgerParseError;
}

/** The redacted notes about the answer that failed. They are for the log, never for the Journal. */
const NOTES = new WeakMap<object, string[]>();

const isObject = (value: unknown): value is object => typeof value === "object" && value !== null;

/** Adds redacted notes to an error and returns it. A thrown value that is not an object gets no note. */
export function withDiagnostics<T>(error: T, notes: readonly string[]): T {
  if (isObject(error)) NOTES.set(error, [...(NOTES.get(error) ?? []), ...notes]);
  return error;
}

export const diagnosticsOf = (error: unknown): string[] => (isObject(error) ? [...(NOTES.get(error) ?? [])] : []);

/** Runs `run`. When it fails, the error gets the notes and is thrown again. */
export async function withNotesOnFailure<T>(notes: readonly string[], run: () => T | Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw withDiagnostics(error, notes);
  }
}

const BLOCK = /HTTP 403|Cloudflare/;
const REDIRECT = /login rejected|HTTP 401/;

/**
 * Turns any error of an Edusky or Mondo read into a `LedgerReadFailure`. HTTP 403 (also the Cloudflare
 * challenge) is a block. A rejected login or HTTP 401 is a login redirect. Everything else is an error.
 * The host, the group and the Child name of the target become `<hidden>` in the message, because the log gets it.
 */
export function asLedgerFailure(error: unknown, { account, child }: ActivityTarget): LedgerReadFailure {
  if (error instanceof LedgerReadFailure) return error;
  const message = errorStatus(error, [new URL(account.origin).host, account.group, child.name]);
  const outcome = BLOCK.test(message) ? "block" : REDIRECT.test(message) ? "login_redirect" : "error";
  return withDiagnostics(new LedgerReadFailure(outcome, message, isDeterministicFailure(error) || outcome === "block"), diagnosticsOf(error));
}
