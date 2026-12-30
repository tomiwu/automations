/**
 * The Edusky ledger reader. A parent login lists its agreements (`ext/agreements`). Each agreement has a document and a balance
 * document (plan rows, made payments, `debtValue`, bank transfer data). The reader reads each login once, even
 * when several Accounts share it, and gives each Account only the agreements that belong to it.
 * Every failure is a `LedgerReadFailure`: a failed read never gives an empty snapshot ("nothing to pay").
 */
import { ledgerEntryKeys } from "@automations/librus-data";
import type { LedgerDisplay, LedgerRowInput, LedgerSnapshot } from "@automations/librus-data";
import type { Runtime } from "@automations/shared";
import { listIds } from "./edusky-billing-shape.ts";
import { agreementText, parseAgreement, type ParsedAgreement } from "./edusky-agreement.ts";
import { authHeaders, CLIENT_SECRET_NAME, login } from "./edusky-source.ts";
import { createHttp, type Http } from "./http.ts";
import { asLedgerFailure, LedgerReadFailure } from "./ledger-failure.ts";
import { ShapeFailure } from "./ledger-shape.ts";
import { eduskyLoginKey, type OrganizerRun } from "./organizer-run.ts";
import type { ActivityTarget } from "./targets.ts";

export { parseAgreement } from "./edusky-agreement.ts";

/** An agreement that the parser did not recognise. Its text still matches it to an Account. */
export interface FailedAgreement {
  text: string;
  failure: LedgerReadFailure;
}

/** One agreement of a login: parsed, or failed. */
export type AgreementRead = ParsedAgreement | FailedAgreement;

const isFailed = (agreement: AgreementRead): agreement is FailedAgreement => "failure" in agreement;

/** The snapshot of the ledger without the fields of the Account. */
export type EduskyLedgerRead = Omit<LedgerSnapshot, "accountId">;

const BLOCK = "Edusky: blocked by the Cloudflare challenge (HTTP 403)";

/** The failure of an answer: a challenge is a block, HTTP 401 is a login redirect, anything else but 200 is an error. */
function answerFailure(response: { status: number; text: string }, what: string): LedgerReadFailure | null {
  if (response.status === 403 && response.text.includes("Just a moment")) return new LedgerReadFailure("block", BLOCK);
  if (response.status === 401) return new LedgerReadFailure("login_redirect", `Edusky ${what}: not authorised (HTTP 401)`);
  return response.status === 200 ? null : new LedgerReadFailure("error", `Edusky ${what}: not available (HTTP ${response.status})`);
}

async function getJson(http: Http, url: string, token: string, what: string): Promise<unknown> {
  const response = await http.request(url, { headers: authHeaders(token) });
  const failure = answerFailure(response, what);
  if (failure) throw failure;
  try {
    return JSON.parse(response.text) as unknown;
  } catch {
    throw new LedgerReadFailure("error", `Edusky ${what}: not JSON (site changed?)`);
  }
}

/** The IDs of the agreements: the list `ext/agreements` of the parent session. An empty list is a failure. */
async function agreementIds(http: Http, api: string, token: string): Promise<number[]> {
  const ids = listIds(await getJson(http, `${api}ext/agreements?page=1&perPage=20`, token, "agreements"));
  if (ids.length === 0) throw new LedgerReadFailure("error", "Edusky: no agreement in the answer");
  return ids;
}

/** The parse of one agreement. A shape failure gives a failed agreement, so the other agreements of the login stay. */
function parseOne(agreement: unknown, balance: unknown): AgreementRead {
  try {
    return parseAgreement(agreement, balance);
  } catch (error) {
    if (error instanceof ShapeFailure) return { text: agreementText(agreement), failure: error };
    throw error;
  }
}

async function readAgreement(http: Http, api: string, token: string, id: number): Promise<AgreementRead> {
  const agreement = await getJson(http, `${api}ext/agreements/${id}`, token, "agreement");
  const balance = await getJson(http, `${api}ext/agreementinvoicesbalance?idAgreement=${id}`, token, "balance");
  return parseOne(agreement, balance);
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
async function readLogin(runtime: Runtime, target: ActivityTarget, run?: OrganizerRun): Promise<AgreementRead[]> {
  try {
    const http = createHttp(runtime);
    const token = await accessToken(runtime, http, target, run);
    const api = `${target.account.origin}/core/web/api/`;
    const agreements: AgreementRead[] = [];
    for (const id of await agreementIds(http, api, token)) agreements.push(await readAgreement(http, api, token, id));
    return agreements;
  } catch (error) {
    throw asLedgerFailure(error, target);
  }
}

const naming = (agreements: readonly AgreementRead[], text: string | null): AgreementRead[] =>
  text ? agreements.filter((agreement) => agreement.text.includes(text.toLowerCase())) : [];

/**
 * The agreements of one Account: the agreements that name its group or, when none does, its Child.
 * The only Account of a login takes all of them when none names its group or Child. With several Accounts
 * on a login and no match, the Account gets an error (never an empty snapshot). A failed agreement among the
 * matched agreements fails the Account with the failure of that agreement. A failed agreement that no Account matches
 * does not change the other Accounts.
 */
export function agreementsOf(agreements: readonly AgreementRead[], target: ActivityTarget, siblings: number): ParsedAgreement[] {
  const matched = matchedAgreements(agreements, target, siblings);
  const failed = matched.find(isFailed);
  if (failed) throw failed.failure;
  return matched.filter((agreement): agreement is ParsedAgreement => !isFailed(agreement));
}

function matchedAgreements(agreements: readonly AgreementRead[], target: ActivityTarget, siblings: number): AgreementRead[] {
  const byGroup = naming(agreements, target.account.group);
  const named = byGroup.length > 0 ? byGroup : naming(agreements, target.child.name);
  if (named.length > 0) return named;
  if (siblings === 1) return [...agreements];
  throw new LedgerReadFailure("error", "Edusky: no agreement for the Account");
}

const byDate = (a: LedgerRowInput, b: LedgerRowInput): number => a.date.localeCompare(b.date);

/** The display metadata of the agreements: the first organizer name, and the course title for each agreement number. */
function displayOf(agreements: readonly ParsedAgreement[]): LedgerDisplay | undefined {
  const organizerName = agreements.find((agreement) => agreement.organizerName !== null)?.organizerName;
  const courses = Object.fromEntries(agreements.flatMap((agreement) => (agreement.courseTitle === null ? [] : [[agreement.title, agreement.courseTitle]])));
  const display: LedgerDisplay = { ...(organizerName ? { organizerName } : {}), ...(Object.keys(courses).length > 0 ? { courses } : {}) };
  return Object.keys(display).length > 0 ? display : undefined;
}

/** Builds the snapshot of an Account from its agreements. The debt is the sum of the `debtValue` of its agreements. */
export function snapshotOf(agreements: readonly ParsedAgreement[]): EduskyLedgerRead {
  const debt = agreements.reduce((sum, agreement) => sum + Math.max(0, agreement.debt), 0);
  const display = displayOf(agreements);
  return {
    service: "edusky",
    banner: { debt: debt > 0, debtAmount: debt > 0 ? debt : null },
    entries: ledgerEntryKeys(agreements.flatMap((agreement) => agreement.entries).sort(byDate)),
    transfer: agreements.map((agreement) => agreement.transfer).find((transfer) => transfer !== null) ?? null,
    ...(display ? { display } : {}),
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
  const logins = new Map<string, Promise<AgreementRead[]>>();
  const siblings = (target: ActivityTarget): number => all.filter((other) => eduskyLoginKey(other.account) === eduskyLoginKey(target.account)).length;
  return {
    async read(target) {
      const key = eduskyLoginKey(target.account);
      if (!logins.has(key)) logins.set(key, readLogin(runtime, target, run));
      return snapshotOf(agreementsOf(await logins.get(key)!, target, siblings(target)));
    },
  };
}
