import { failureOutcome, type PartialFailure } from "@automations/shared";
import type { LedgerState } from "./ledger-view.ts";

/** The steps of a run that send to Telegram. Any other step works on Supabase. */
const TELEGRAM_STEPS: readonly string[] = ["photos", "cancel edit", "deliver", "debt alerts"];

/** The partial failure of one failure text `<step>: <message>`. It keeps the step name, the service and a code, never the message. */
function stepFailure(text: string): PartialFailure {
  const step = text.split(":")[0] ?? "";
  return { part: step, service: TELEGRAM_STEPS.includes(step) ? "telegram" : "supabase", outcome: failureOutcome(text) };
}

const ledgerFailure = (state: LedgerState): PartialFailure => ({ part: "ledger", service: state.account.service, outcome: state.reason ?? "error" });

/**
 * The parts of a scheduled run that did not succeed: each ledger that is not fresh (it gave no Payment, no cancel and no QR),
 * then each failed step. The list holds service names and codes only: no account ID, child name or URL.
 */
export function partialFailuresOf(states: readonly LedgerState[], failures: readonly string[]): PartialFailure[] {
  return [...states.filter((state) => !state.fresh).map(ledgerFailure), ...failures.map(stepFailure)];
}
