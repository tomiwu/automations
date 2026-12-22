import type { LedgerCheckOutcome } from "@automations/librus-data";

export type LedgerFailureOutcome = Exclude<LedgerCheckOutcome, "ok">;

/** A failed ledger read with its outcome. The message holds no secret and no page value. */
export class LedgerReadFailure extends Error {
  readonly outcome: LedgerFailureOutcome;

  constructor(outcome: LedgerFailureOutcome, message: string) {
    super(message);
    this.name = "LedgerReadFailure";
    this.outcome = outcome;
  }
}

const BLOCK = /HTTP 403|Cloudflare/;
const REDIRECT = /login rejected|HTTP 401/;

/**
 * Turns any error of an Edusky or Mondo read into a `LedgerReadFailure`. HTTP 403 (also the Cloudflare
 * challenge) is a block. A rejected login or HTTP 401 is a login redirect. Everything else is an error.
 */
export function asLedgerFailure(error: unknown): LedgerReadFailure {
  if (error instanceof LedgerReadFailure) return error;
  const message = error instanceof Error ? error.message : String(error);
  if (BLOCK.test(message)) return new LedgerReadFailure("block", message);
  return new LedgerReadFailure(REDIRECT.test(message) ? "login_redirect" : "error", message);
}
