import type { Account } from "@automations/shared";
import type { Http } from "./http.ts";

/** The open Mondo session of one Account: the cookie jar, with the child already selected. */
export interface MondoSession {
  http: Http;
  childHash: string;
}

/**
 * State that the Sessions step shares with the ledger step of one run. A live Edusky login puts its access
 * token here (by login), and a live Mondo login puts its session here (by Account), so the ledger step sends
 * no second login. Both maps are empty when the Sessions came from nowhere (for example a test).
 */
export interface OrganizerRun {
  edusky: Map<string, string>;
  mondo: Map<string, MondoSession>;
}

export const newOrganizerRun = (): OrganizerRun => ({ edusky: new Map(), mondo: new Map() });

/** Accounts with the same origin and login secret share one Edusky login. */
export const eduskyLoginKey = (account: Pick<Account, "origin" | "login_secret">): string => `${account.origin}|${account.login_secret}`;
