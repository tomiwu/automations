/**
 * The Edusky ledger reader. A parent login lists its agreements. Each agreement has a document and a balance
 * document (plan rows, made payments, `debtValue`, bank transfer data). The reader reads each login once, even
 * when several Accounts share it, and gives each Account only the agreements that belong to it.
 * Every failure is a `LedgerReadFailure`: a failed read never gives an empty snapshot ("nothing to pay").
 */
import { ledgerEntryKeys } from "@automations/librus-data";
import type { LedgerRowInput, LedgerSnapshot } from "@automations/librus-data";
import type { Runtime } from "@automations/shared";
import { authIds, listIds } from "./edusky-billing-shape.ts";
import { parseAgreement, type ParsedAgreement } from "./edusky-agreement.ts";
import { authHeaders, CLIENT_SECRET_NAME, login } from "./edusky-source.ts";
import { createHttp, type Http } from "./http.ts";
import { describeResponse } from "./ledger-diagnostics.ts";
import { asLedgerFailure, isDeterministicStatus, LedgerReadFailure, withDiagnostics, withNotesOnFailure } from "./ledger-failure.ts";
import { eduskyLoginKey, type OrganizerRun } from "./organizer-run.ts";
import type { ActivityTarget } from "./targets.ts";

export { parseAgreement } from "./edusky-agreement.ts";

/** The snapshot of the ledger without the fields of the Account. */
export type EduskyLedgerRead = Omit<LedgerSnapshot, "accountId">;

const BLOCK = "Edusky: blocked by the Cloudflare challenge (HTTP 403)";

/** The failure of an answer: a challenge is a block, HTTP 401 is a login redirect, anything else but 200 is an error. */
function answerFailure(response: { status: number; text: string }, what: string): LedgerReadFailure | null {
  if (response.status === 403 && response.text.includes("Just a moment")) return new LedgerReadFailure("block", BLOCK, true);
  if (response.status === 401) return new LedgerReadFailure("login_redirect", `Edusky ${what}: not authorised (HTTP 401)`);
  if (response.status === 200) return null;
  return new LedgerReadFailure("error", `Edusky ${what}: not available (HTTP ${response.status})`, isDeterministicStatus(response.status));
}

/** A parsed JSON answer, and the redacted note about it. The note has the status, type, length and key shape. */
interface JsonAnswer {
  value: unknown;
  note: string;
}

async function getJson(http: Http, url: string, token: string, what: string): Promise<JsonAnswer> {
  const response = await http.request(url, { headers: authHeaders(token) });
  const note = describeResponse(what, response);
  const failure = answerFailure(response, what);
  if (failure) throw withDiagnostics(failure, [note]);
  try {
    return { value: JSON.parse(response.text) as unknown, note };
  } catch {
    throw withDiagnostics(new LedgerReadFailure("error", `Edusky ${what}: not JSON (site changed?)`, true), [note]);
  }
}

/** The IDs of the list endpoint, used when `users/auth` has no agreement identifier. */
async function listedIds(http: Http, api: string, token: string): Promise<number[]> {
  const list = await getJson(http, `${api}agreements?page=1&perPage=20`, token, "agreements");
  const ids = listIds(list.value);
  if (ids.length === 0) throw withDiagnostics(new LedgerReadFailure("error", "Edusky: no agreement in the answer", true), [list.note]);
  return ids;
}

async function readAgreement(http: Http, api: string, token: string, id: number): Promise<ParsedAgreement> {
  const agreement = await getJson(http, `${api}ext/agreements/${id}`, token, "agreement");
  const balance = await getJson(http, `${api}ext/agreementinvoicesbalance?idAgreement=${id}`, token, "balance");
  return withNotesOnFailure([agreement.note, balance.note], () => parseAgreement(agreement.value, balance.value));
}

/**
 * The agreements of the login: the IDs from `users/auth`, or from the list when `users/auth` has none, and
 * two documents for each ID. When `users/auth` has no ID, a later failure also carries the note of `users/auth`.
 */
async function readAgreements(http: Http, api: string, token: string): Promise<ParsedAgreement[]> {
  const auth = await getJson(http, `${api}common/users/auth`, token, "user");
  const fromAuth = authIds(auth.value);
  const listed = fromAuth.length === 0;
  return withNotesOnFailure(listed ? [auth.note] : [], async () => {
    const agreements: ParsedAgreement[] = [];
    for (const id of listed ? await listedIds(http, api, token) : fromAuth) agreements.push(await readAgreement(http, api, token, id));
    return agreements;
  });
}

async function accessToken(runtime: Runtime, http: Http, target: ActivityTarget, run?: OrganizerRun): Promise<string> {
  const key = eduskyLoginKey(target.account);
  const shared = run?.edusky.get(key);
  if (shared !== undefined) return shared;
  const { account } = target;
  const token = await login(http, account.origin, {
    login: await runtime.secret(account.login_secret),
    password: await runtime.secret(account.password_secret),
    clientSecret: await runtime.secret(CLIENT_SECRET_NAME),
  });
  run?.edusky.set(key, token);
  return token;
}

/** Reads all agreements of the login of the target: the login, the list, and two documents for each agreement. */
async function readLogin(runtime: Runtime, target: ActivityTarget, run?: OrganizerRun): Promise<ParsedAgreement[]> {
  try {
    const http = createHttp(runtime);
    const token = await accessToken(runtime, http, target, run);
    return await readAgreements(http, `${target.account.origin}/core/web/api/`, token);
  } catch (error) {
    throw asLedgerFailure(error, target);
  }
}

const naming = (agreements: readonly ParsedAgreement[], text: string | null): ParsedAgreement[] =>
  text ? agreements.filter((agreement) => agreement.text.includes(text.toLowerCase())) : [];

/**
 * The agreements of one Account: the agreements that name its group or, when none does, its Child.
 * The only Account of a login takes all of them when none names its group or Child. With several Accounts
 * on a login and no match, the Account gets an error (never an empty snapshot).
 */
export function agreementsOf(agreements: readonly ParsedAgreement[], target: ActivityTarget, siblings: number): ParsedAgreement[] {
  const byGroup = naming(agreements, target.account.group);
  const named = byGroup.length > 0 ? byGroup : naming(agreements, target.child.name);
  if (named.length > 0) return named;
  if (siblings === 1) return [...agreements];
  throw new LedgerReadFailure("error", "Edusky: no agreement for the Account", true);
}

const byDate = (a: LedgerRowInput, b: LedgerRowInput): number => a.date.localeCompare(b.date);

/** Builds the snapshot of an Account from its agreements. The debt is the sum of the `debtValue` of its agreements. */
export function snapshotOf(agreements: readonly ParsedAgreement[]): EduskyLedgerRead {
  const debt = agreements.reduce((sum, agreement) => sum + Math.max(0, agreement.debt), 0);
  return {
    service: "edusky",
    banner: { debt: debt > 0, debtAmount: debt > 0 ? debt : null },
    entries: ledgerEntryKeys(agreements.flatMap((agreement) => agreement.entries).sort(byDate)),
    transfer: agreements.map((agreement) => agreement.transfer).find((transfer) => transfer !== null) ?? null,
  };
}

export interface EduskyLedgerReader {
  /** Reads the ledger of one Account. It rejects with a `LedgerReadFailure`. */
  read(target: ActivityTarget): Promise<EduskyLedgerRead>;
}

/**
 * Makes the reader of one run. `all` holds the Edusky targets that can share a login. The read of a login
 * (also a failed one) happens once per run. With `run`, it uses the access token of the Sessions step.
 */
export function createEduskyLedgerReader(runtime: Runtime, all: readonly ActivityTarget[], run?: OrganizerRun): EduskyLedgerReader {
  const logins = new Map<string, Promise<ParsedAgreement[]>>();
  const siblings = (target: ActivityTarget): number => all.filter((other) => eduskyLoginKey(other.account) === eduskyLoginKey(target.account)).length;
  return {
    async read(target) {
      const key = eduskyLoginKey(target.account);
      if (!logins.has(key)) logins.set(key, readLogin(runtime, target, run));
      return snapshotOf(agreementsOf(await logins.get(key)!, target, siblings(target)));
    },
  };
}
