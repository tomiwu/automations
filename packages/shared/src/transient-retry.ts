import type { LogLevel } from "./runtime.ts";

/** The most attempts of one operation, the first one included. */
export const RETRY_ATTEMPTS = 3;
/** The wait before the second attempt. Each next wait is 3 times longer: 500 ms, 1.5 s. */
export const RETRY_BASE_DELAY_MS = 500;

const BACKOFF_FACTOR = 3;
const TRANSIENT_STATUSES: readonly number[] = [429, 502, 503, 504];
const TRANSIENT_NAMES: readonly string[] = ["TimeoutError", "AbortError"];
const NETWORK_TEXT = /fetch failed|failed to fetch|network|terminated|socket|ECONN|ENOTFOUND|EAI_AGAIN/i;
const D1_OVERLOAD = /overloaded|Too many resources consumed/i;
const CLASS_MAX = 40;

/** An HTTP answer that is not a success. The message can hold the body, so no log line uses it. */
export class HttpStatusError extends Error {
  override name = "HttpStatusError";

  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message);
  }
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : "");
const nameOf = (error: unknown): string => (error instanceof Error ? error.name : "");

function statusOf(error: unknown): number | undefined {
  const status = (error as { status?: unknown } | null)?.status;
  return typeof status === "number" ? status : undefined;
}

const isD1Overload = (error: unknown): boolean => messageOf(error).includes("D1_ERROR") && D1_OVERLOAD.test(messageOf(error));

function isNetworkError(error: unknown): boolean {
  if (!(error instanceof TypeError)) return false;
  return NETWORK_TEXT.test(error.message) || error.cause !== undefined;
}

/**
 * True for a fault that a second attempt can fix: the D1 overload error of the Kody package storage, HTTP 429, 502, 503
 * and 504, a fetch timeout or abort, and a network `TypeError` of fetch. Any other error is final.
 */
export function isTransientError(error: unknown): boolean {
  if (isD1Overload(error)) return true;
  if (TRANSIENT_STATUSES.includes(statusOf(error) ?? 0)) return true;
  return TRANSIENT_NAMES.includes(nameOf(error)) || isNetworkError(error);
}

/** The class of an error for a log line. It holds no message, no URL and no value. */
export function errorClass(error: unknown): string {
  if (isD1Overload(error)) return "D1Overload";
  const status = statusOf(error);
  if (status !== undefined) return `HTTP ${status}`;
  const name = nameOf(error).replace(/[^A-Za-z0-9_]/g, "").slice(0, CLASS_MAX);
  return name === "" || name === "Error" ? "UnknownError" : name;
}

export interface TransientRetryOptions {
  /** The name of the operation in the log line, for example `package storage get`. Never put a value in it. */
  name: string;
  /** The most attempts, the first one included. The default is 3. */
  attempts?: number;
  /** The wait before the second attempt, in milliseconds. The default is 500. */
  baseDelayMs?: number;
  /** Decides if an error is worth a retry. It can be async, for example to check a budget. */
  isTransient?: (error: unknown) => boolean | Promise<boolean>;
  /** The wait function. Tests replace it, so they do not wait. */
  sleep?: (ms: number) => Promise<void>;
  log?: (level: LogLevel, message: string) => void;
  /** A number from 0 up to 1 for the jitter. */
  random?: () => number;
}

const realSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type Settings = Required<Omit<TransientRetryOptions, "log">> & Pick<TransientRetryOptions, "log">;

const DEFAULTS = { attempts: RETRY_ATTEMPTS, baseDelayMs: RETRY_BASE_DELAY_MS, isTransient: isTransientError, sleep: realSleep, random: Math.random };

/** The options with the defaults. An option that is `undefined` keeps its default. */
function settingsOf(options: TransientRetryOptions): Settings {
  const given = Object.entries(options).filter(([, value]) => value !== undefined);
  return { ...DEFAULTS, ...Object.fromEntries(given) } as Settings;
}

/** The wait before attempt `failed + 1`: growth by 3 for each failure, and a jitter of 25 % up or down. */
function waitBefore(failed: number, settings: Settings): number {
  return Math.round(settings.baseDelayMs * BACKOFF_FACTOR ** (failed - 1) * (0.75 + settings.random() * 0.5));
}

async function isFinal(error: unknown, attempt: number, settings: Settings): Promise<boolean> {
  return attempt >= settings.attempts || !(await settings.isTransient(error));
}

async function backOff(error: unknown, attempt: number, settings: Settings): Promise<void> {
  const wait = waitBefore(attempt, settings);
  settings.log?.("warn", `retry ${settings.name} attempt=${attempt}/${settings.attempts} error=${errorClass(error)} wait=${wait}ms`);
  await settings.sleep(wait);
}

/**
 * Runs `operation` and tries again after a transient error (see `isTransientError`), with an exponential backoff and
 * jitter. Each retry logs one `warn` line with the operation name, the attempt and the error class. The last error is
 * thrown as it is. `operation` gets the attempt number, starting at 1. Retry only an operation that is safe to repeat.
 */
export async function withTransientRetry<T>(operation: (attempt: number) => Promise<T>, options: TransientRetryOptions): Promise<T> {
  const settings = settingsOf(options);
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await operation(attempt);
    } catch (error) {
      if (await isFinal(error, attempt, settings)) throw error;
      await backOff(error, attempt, settings);
    }
  }
}
