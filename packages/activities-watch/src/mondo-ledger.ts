/**
 * The Mondo ledger reader. The parent panel gives only the signed balance of the selected child, at
 * `/parent/xhr-saldo/<child hash>`. It has no rows, no bank account, no title and no due date.
 * Every failure is a `LedgerReadFailure`: the reader never gives `balance: 0` for a page that it could not read.
 */
import * as cheerio from "cheerio";
import type { LedgerSnapshot } from "@automations/librus-data";
import type { Runtime } from "@automations/shared";
import { createHttp } from "./http.ts";
import { describeResponse } from "./ledger-diagnostics.ts";
import { asLedgerFailure, isDeterministicStatus, LedgerReadFailure, withDiagnostics } from "./ledger-failure.ts";
import { AMOUNT_PATTERN, signedGrosze } from "./money.ts";
import { loginRejected, openChild } from "./mondo-source.ts";
import type { MondoSession } from "./organizer-run.ts";
import type { ActivityTarget } from "./targets.ts";

/** The snapshot of the ledger without the fields of the Account. */
export type MondoLedgerRead = Omit<LedgerSnapshot, "accountId">;

const AMOUNT = new RegExp(`${AMOUNT_PATTERN}\\s*zł`, "i");
const SALDO_MISSING = "Mondo: saldo not found (site changed?)";

/** Reads the signed balance of the saldo page as integer grosze. It throws when there is no amount. */
export function parseSaldo(html: string): number {
  const match = AMOUNT.exec(cheerio.load(html).root().text());
  if (!match) throw new LedgerReadFailure("error", SALDO_MISSING, true);
  return signedGrosze(match);
}

/** The failure of a saldo answer that is not a page with an amount, or no failure. */
function answerFailure(status: number, text: string): LedgerReadFailure | null {
  if (status === 403) return new LedgerReadFailure("block", "Mondo: saldo not available (HTTP 403)", true);
  if (status === 401 || loginRejected(text)) return new LedgerReadFailure("login_redirect", `Mondo: login page instead of the saldo (HTTP ${status})`);
  return status === 200 ? null : new LedgerReadFailure("error", `Mondo: saldo not available (HTTP ${status})`, isDeterministicStatus(status));
}

/** The balance of the answer. A failure carries the redacted note about the answer. */
function saldoOf(text: string, note: string): number {
  try {
    return parseSaldo(text);
  } catch (error) {
    throw error instanceof Error ? withDiagnostics(error, [note]) : error;
  }
}

async function sessionOf(runtime: Runtime, target: ActivityTarget): Promise<MondoSession> {
  const { account, child } = target;
  const secrets = { login: await runtime.secret(account.login_secret), password: await runtime.secret(account.password_secret) };
  const http = createHttp(runtime);
  return { http, childHash: await openChild(http, account.origin, secrets, account.group ?? child.name) };
}

/**
 * Reads the balance of one Mondo Account. With `shared` it uses the session of the Sessions step and sends no
 * login request. A negative balance is a debt.
 */
export async function readMondoLedger(runtime: Runtime, target: ActivityTarget, shared?: MondoSession): Promise<MondoLedgerRead> {
  try {
    const { http, childHash } = shared ?? (await sessionOf(runtime, target));
    const answer = await http.request(`${target.account.origin}/parent/xhr-saldo/${childHash}`, { headers: { "x-requested-with": "XMLHttpRequest" } });
    const note = describeResponse("saldo", answer);
    const failure = answerFailure(answer.status, answer.text);
    if (failure) throw withDiagnostics(failure, [note]);
    const balance = saldoOf(answer.text, note);
    return { service: "mondo", entries: [], balance, banner: { debt: balance < 0, debtAmount: balance < 0 ? Math.abs(balance) : null }, transfer: null };
  } catch (error) {
    throw asLedgerFailure(error, target);
  }
}
