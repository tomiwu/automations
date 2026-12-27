/**
 * The Mondo ledger reader. The parent panel gives only the signed balance of the selected child, at
 * `/parent/xhr-saldo/<child hash>`. It has no rows, no bank account, no title and no due date.
 * Every failure is a `LedgerReadFailure`: the reader never gives `balance: 0` for a page that it could not read.
 */
import * as cheerio from "cheerio";
import type { LedgerSnapshot } from "@automations/librus-data";
import type { Runtime } from "@automations/shared";
import { createHttp } from "./http.ts";
import { asLedgerFailure, LedgerReadFailure } from "./ledger-failure.ts";
import { AMOUNT_PATTERN, signedGrosze } from "./money.ts";
import { loginRejected, openChild } from "./mondo-source.ts";
import type { MondoSession } from "./organizer-run.ts";
import type { ActivityTarget } from "./targets.ts";

/** The snapshot of the ledger without the fields of the Account. */
export type MondoLedgerRead = Omit<LedgerSnapshot, "accountId">;

const CURRENCY = String.raw`\s*(?:zł|PLN)(?![\p{L}])`;
/** The amount right after the word `saldo`. The live page has `Twoje saldo -50,00 PLN Ostatnia płatność: 50,00 PLN`. */
const SALDO_AMOUNT = new RegExp(String.raw`saldo[\s:]*${AMOUNT_PATTERN}${CURRENCY}`, "iu");
/** Any amount with a currency. The reader uses it only when the page has no word `saldo`. */
const ANY_AMOUNT = new RegExp(`${AMOUNT_PATTERN}${CURRENCY}`, "iu");
const SALDO_MISSING = "Mondo: saldo not found (site changed?)";

/**
 * Reads the signed balance of the saldo page as integer grosze. The currency is `PLN` or `zł`.
 * It throws when there is no amount. When the page has the word `saldo`, only the amount after it counts, so the
 * amount of the last payment is never the balance.
 */
export function parseSaldo(html: string): number {
  const text = cheerio.load(html).root().text();
  const match = SALDO_AMOUNT.exec(text) ?? (/saldo/i.test(text) ? null : ANY_AMOUNT.exec(text));
  if (!match) throw new LedgerReadFailure("error", SALDO_MISSING);
  return signedGrosze(match);
}

/** The failure of a saldo answer that is not a page with an amount, or no failure. */
function answerFailure(status: number, text: string): LedgerReadFailure | null {
  if (status === 403) return new LedgerReadFailure("block", "Mondo: saldo not available (HTTP 403)");
  if (status === 401 || loginRejected(text)) return new LedgerReadFailure("login_redirect", `Mondo: login page instead of the saldo (HTTP ${status})`);
  return status === 200 ? null : new LedgerReadFailure("error", `Mondo: saldo not available (HTTP ${status})`);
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
    const failure = answerFailure(answer.status, answer.text);
    if (failure) throw failure;
    const balance = parseSaldo(answer.text);
    return { service: "mondo", entries: [], balance, banner: { debt: balance < 0, debtAmount: balance < 0 ? Math.abs(balance) : null }, transfer: null };
  } catch (error) {
    throw asLedgerFailure(error, target);
  }
}
