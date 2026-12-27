/**
 * The pause of a ledger Account. The state is in the payload of the `LedgerChecked` event, so no new storage is
 * needed. An Account pauses after two consecutive identical deterministic failures. A paused Account gets no
 * ledger request until a new deployment or seven days after the pause, whichever comes first.
 */
import type { JournalEvent, LedgerCheck, LedgerFailureCount, LedgerPause } from "@automations/librus-data";
import { sanitizeLedgerError } from "./ledger-journal.ts";

/** Consecutive identical deterministic failures that pause an Account. */
export const PAUSE_AFTER = 2;

/** A paused Account resumes after this time, also without a new deployment. */
export const RESUME_AFTER_MS = 7 * 24 * 60 * 60 * 1000;

/** The state that a check head holds. `pauseInvalid` is true when the head has a pause that cannot be read. */
export interface FailureState {
  failure?: LedgerFailureCount;
  pause?: LedgerPause;
  pauseInvalid?: true;
}

/** What a failed read gives to the state. */
export interface FailureSignal {
  signature: string;
  deterministic: boolean;
}

export type PauseDecision = "none" | "paused" | "resume";

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

const isCount = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value) && value > 0;
const isTime = (value: unknown): value is string => typeof value === "string" && !Number.isNaN(Date.parse(value));

function failureOf(value: unknown): LedgerFailureCount | undefined {
  if (!isRecord(value)) return undefined;
  return typeof value.signature === "string" && isCount(value.count) ? { signature: value.signature, count: value.count } : undefined;
}

function pauseOf(value: unknown): LedgerPause | undefined {
  if (!isRecord(value)) return undefined;
  return isTime(value.since) && typeof value.deployment === "string" ? { since: value.since, deployment: value.deployment } : undefined;
}

/** The pause part of a state: none, the pause, or the mark for a pause that cannot be read. */
function pauseState(raw: unknown): Pick<FailureState, "pause" | "pauseInvalid"> {
  if (raw === undefined) return {};
  const pause = pauseOf(raw);
  return pause ? { pause } : { pauseInvalid: true };
}

/** The state of a check head. A part that is not valid is dropped, so the count starts again. */
export function failureStateOf(head: JournalEvent | undefined): FailureState {
  if (!head) return {};
  const payload = head.payload as Partial<Record<keyof LedgerCheck, unknown>>;
  const failure = failureOf(payload.failure);
  return { ...(failure ? { failure } : {}), ...pauseState(payload.pause) };
}

/**
 * `paused`: send no request. `resume`: make one attempt now (new deployment, seven days, or a pause that
 * cannot be read). `none`: the Account is not paused.
 */
export function pauseDecision(state: FailureState, now: Date, deployment: string): PauseDecision {
  if (state.pauseInvalid) return "resume";
  if (!state.pause) return "none";
  if (state.pause.deployment !== deployment) return "resume";
  return now.getTime() - Date.parse(state.pause.since) >= RESUME_AFTER_MS ? "resume" : "paused";
}

/** Why a paused Account reads again, for the log. */
export function resumeReason(state: FailureState, deployment: string): string {
  if (!state.pause) return "saved pause not valid";
  return state.pause.deployment !== deployment ? "new deployment" : "7 days";
}

/** The signature of a failure: the outcome and the sanitized message. It holds no page value. */
export const signatureOf = (outcome: string, message: string): string => `${outcome}:${sanitizeLedgerError(message)}`;

/**
 * The state after a failed read. A deterministic failure with the same signature adds 1 to the count. Another
 * signature starts at 1. A transient failure drops the state. From the second identical failure on, the
 * Account is paused.
 */
export function nextFailureState(previous: FailureState, failure: FailureSignal, now: Date, deployment: string): FailureState {
  if (!failure.deterministic) return {};
  const count = (previous.failure?.signature === failure.signature ? previous.failure.count : 0) + 1;
  const next: FailureState = { failure: { signature: failure.signature, count } };
  return count >= PAUSE_AFTER ? { ...next, pause: { since: now.toISOString(), deployment } } : next;
}
