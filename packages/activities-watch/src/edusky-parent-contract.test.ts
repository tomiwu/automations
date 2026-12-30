/**
 * Contract test: the ledger reader and the diagnostic export run against a fake server that acts like the real
 * `ROLE_PARENT` session. The server knows only the confirmed parent-session endpoints. It records every request.
 * A reader that asks for any other Edusky data endpoint fails the test. The old list `agreements?...` answers
 * HTTP 403, as it does for a parent, and `common/users/auth` has no `agreements` field.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, relative } from "node:path";
import { createMemoryStorage, ledgerCheckStream, ledgerStream } from "@automations/librus-data";
import { countFetches, fakeRuntime, type Account, type Config } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { newActiveNowRun } from "./activenow-source.ts";
import { eduskyBillingShapeExport } from "./edusky-billing-shape.ts";
import { createEduskyLedgerReader } from "./edusky-ledger.ts";
import {
  eduskyForbiddenList,
  eduskyParentAgreement,
  eduskyParentAgreementTwo,
  eduskyParentAuth,
  eduskyParentBalance,
  eduskyParentBalanceTwo,
  eduskyParentList,
} from "./fixtures/edusky-parent-ledger.ts";
import { runLedgerStep } from "./ledger-step.ts";
import { activityTargets } from "./targets.ts";
import { CHILD1, FAMILY_ID, SECRETS, danceActivity, eduskyAccount, readOnlyStorage, testConfig } from "./test-fixtures.ts";

const ORIGIN = "https://organizer.edusky.example.org";
const NOW = new Date("2026-10-20T08:00:00Z");
const NRB = "61109010140000071219812874";
const SECOND_ACCOUNT = "00000000-0000-4000-8000-0000000000a9";
const CLOUDFLARE = "<html><title>Just a moment...</title></html>";

type Answer = { status?: number; body: string };
type Routes = Record<string, Answer>;
const json = (value: unknown, status = 200): Answer => ({ status, body: JSON.stringify(value) });

const LIST = "api/ext/agreements?page=1&perPage=20";
const OLD_LIST = "api/agreements?page=1&perPage=20";
const AUTH = "api/common/users/auth";
const agreementPath = (id: number): string => `api/ext/agreements/${id}`;
const balancePath = (id: number): string => `api/ext/agreementinvoicesbalance?idAgreement=${id}`;

/** The confirmed parent-session data endpoints, in the order in which the readers ask for them. */
const LEDGER_ENDPOINTS = [LIST, agreementPath(90210), balancePath(90210), agreementPath(90211), balancePath(90211)];
/** The diagnostic export reads the auth shape and only the first agreement. */
const DIAGNOSTIC_ENDPOINTS = [AUTH, LIST, agreementPath(90210), balancePath(90210)];

/** The routes of a parent session. Every other path is unknown to the server (HTTP 404). */
function parentRoutes(overrides: Routes = {}): Routes {
  return {
    "external/baseconfig": json({ OAuth2: { clientId: "cid", accessTokenUri: `${ORIGIN}/core/web/oauth/v2/token` } }),
    "oauth/v2/token": json({ access_token: "tok" }),
    [AUTH]: json(eduskyParentAuth),
    [OLD_LIST]: json(eduskyForbiddenList, 403),
    [LIST]: json(eduskyParentList),
    [agreementPath(90210)]: json(eduskyParentAgreement),
    [balancePath(90210)]: json(eduskyParentBalance),
    [agreementPath(90211)]: json(eduskyParentAgreementTwo),
    [balancePath(90211)]: json(eduskyParentBalanceTwo),
    ...overrides,
  };
}

/** The fake parent server. `data()` has each data request (`api/...`) as a path with its query, after `/core/web/`. */
function parentServer(overrides: Routes = {}, now: Date = NOW) {
  const routes = parentRoutes(overrides);
  const calls: string[] = [];
  const runtime = fakeRuntime({
    secrets: SECRETS,
    now,
    respond: (input) => {
      const url = new URL(input);
      const path = url.pathname.replace("/core/web/", "");
      const key = path.startsWith("api/") ? `${path}${url.search}` : path;
      calls.push(key);
      const answer = routes[key] ?? { status: 404, body: "missing" };
      return new Response(answer.body, { status: answer.status ?? 200 });
    },
  });
  const data = (): string[] => calls.filter((call) => call.startsWith("api/"));
  return { runtime, data };
}

/** The data requests that are not in the list of the allowed endpoints. */
const unexpected = (data: readonly string[], allowed: readonly string[]): string[] => data.filter((call) => !allowed.includes(call));

const secondAccount: Account = { ...eduskyAccount, id: SECOND_ACCOUNT, child_id: CHILD1, group: "Group Red" };

/** Two Accounts on one parent login: `Child Two` (Group Blue) and `Child One` (Group Red). */
function twoAccounts(): Config {
  const config = testConfig();
  config.accounts = [eduskyAccount, secondAccount];
  config.activities = [danceActivity, { ...danceActivity, id: "act-second", account_id: SECOND_ACCOUNT, child_id: CHILD1 }];
  return config;
}

async function savedLedger(storage: ReturnType<typeof createMemoryStorage>, accountId: string) {
  const events = (await storage.listEvents(FAMILY_ID)).filter((event) => event.stream === ledgerStream(accountId));
  return events.map((event) => event.payload as { banner: { debt: boolean; debtAmount: number | null }; entries: { date: string; kind: string; amount: number }[]; transfer: unknown; display?: unknown });
}

const checksOf = async (storage: ReturnType<typeof createMemoryStorage>, accountId: string) =>
  (await storage.listEvents(FAMILY_ID)).filter((event) => event.stream === ledgerCheckStream(accountId)).map((event) => event.payload);

function stepOf(server: ReturnType<typeof parentServer>, storage: ReturnType<typeof createMemoryStorage>, config: Config) {
  return runLedgerStep({ runtime: server.runtime, storage, familyId: FAMILY_ID, targets: activityTargets(config).targets, run: newActiveNowRun() });
}

describe("the parent session contract: ledger reader", () => {
  it("asks only for the confirmed parent-session endpoints, and never for users/auth or the old list", async () => {
    const config = twoAccounts();
    const server = parentServer();
    const all = activityTargets(config).targets;
    const reader = createEduskyLedgerReader(server.runtime, all);
    await reader.read(all[0]!);
    await reader.read(all[1]!);
    expect(server.data()).toEqual(LEDGER_ENDPOINTS);
  });

  it("gives each Account only its own agreements, with the entries, the debt and the bank account", async () => {
    const config = twoAccounts();
    const storage = createMemoryStorage({ configs: [config], now: () => NOW });
    const server = parentServer();
    expect(await stepOf(server, storage, config)).toEqual({ accounts: 2, due: 2, read: 2, changed: 2, failed: 0, partialFailures: [] });
    const [childTwo] = await savedLedger(storage, eduskyAccount.id);
    expect(childTwo?.entries.map((entry) => [entry.date, entry.kind, entry.amount])).toEqual([
      ["2026-10-02", "payment", 12050],
      ["2026-10-10", "charge", 12050],
      ["2026-11-10", "charge", 12050],
    ]);
    expect(childTwo?.banner).toEqual({ debt: true, debtAmount: 12050 });
    expect(childTwo?.transfer).toMatchObject({ account: NRB });
    expect(childTwo?.display).toEqual({ courses: { "AB12CD34/2026": "Example Course" } });
    const [childOne] = await savedLedger(storage, SECOND_ACCOUNT);
    expect(childOne?.entries.map((entry) => [entry.date, entry.kind, entry.amount])).toEqual([["2026-10-12", "charge", 8000]]);
    expect(childOne?.banner).toEqual({ debt: true, debtAmount: 8000 });
    expect(childOne?.transfer).toMatchObject({ account: NRB });
    expect(childOne?.display).toEqual({ courses: { "EF56GH78/2026": "Example Course" } });
    expect(unexpected(server.data(), LEDGER_ENDPOINTS)).toEqual([]);
  });
});

describe("the parent session contract: diagnostic export", () => {
  it("asks only for the confirmed parent-session endpoints and keeps the auth shape", async () => {
    const config = twoAccounts();
    const server = parentServer();
    const counter = countFetches(server.runtime.fetch);
    const deps = { runtime: { ...server.runtime, fetch: counter.fetch }, storage: readOnlyStorage(config), familyId: FAMILY_ID, counter };
    const result = await eduskyBillingShapeExport(deps, {});
    expect(server.data()).toEqual(DIAGNOSTIC_ENDPOINTS);
    expect(result.accounts[0]).toMatchObject({ account: "account 1", authStatus: 200, listStatus: 200, agreementCount: 2, agreementStatus: 200, balanceStatus: 200 });
    expect(JSON.parse(result.accounts[0]!.authShape!).roles).toEqual({ $length: 1, $item: "<text>" });
    expect(result.accounts[1]).toEqual({ account: "account 2", sameAs: "account 1" });
    expect(result.fetches?.total).toBe(6);
  });
});

describe("the parent session contract: failures through the ledger step", () => {
  const LATER = new Date(NOW.getTime() + 21 * 3_600_000);
  const cases: [string, Routes, string][] = [
    ["HTTP 403 on the list", { [LIST]: json(eduskyForbiddenList, 403) }, "error"],
    ["HTTP 401 on the list", { [LIST]: { status: 401, body: "" } }, "login_redirect"],
    ["a Cloudflare challenge on the list", { [LIST]: { status: 403, body: CLOUDFLARE } }, "block"],
    ["malformed JSON on the list", { [LIST]: { body: "<html>" } }, "error"],
    ["an unknown shape of the list", { [LIST]: json({ result: [{ id: 90210 }] }) }, "error"],
    ["an empty list in a wrapper", { [LIST]: json({ data: [] }) }, "error"],
    ["an empty top-level list", { [LIST]: json([]) }, "error"],
    ["a list row without a numeric id", { [LIST]: json({ data: [{ id: 90210 }, { id: "90211" }] }) }, "error"],
  ];

  it.each(cases)("keeps the previous snapshot and saves no empty snapshot for %s", async (_name, overrides, outcome) => {
    const config = twoAccounts();
    const storage = createMemoryStorage({ configs: [config], now: () => NOW });
    await stepOf(parentServer(), storage, config);
    const before = [await savedLedger(storage, eduskyAccount.id), await savedLedger(storage, SECOND_ACCOUNT)];
    const failing = parentServer(overrides, LATER);
    const summary = await stepOf(failing, storage, config);
    expect(summary).toMatchObject({ due: 2, read: 0 });
    expect(summary.failed).toBeGreaterThan(0);
    expect([await savedLedger(storage, eduskyAccount.id), await savedLedger(storage, SECOND_ACCOUNT)]).toEqual(before);
    expect(before[0]).toHaveLength(1);
    const checks = await checksOf(storage, eduskyAccount.id);
    expect(checks.at(-1)).toMatchObject({ outcome, entries: 0 });
    expect(unexpected(failing.data(), LEDGER_ENDPOINTS)).toEqual([]);
  });

  it("saves no snapshot at all when the first read fails", async () => {
    const config = twoAccounts();
    const storage = createMemoryStorage({ configs: [config], now: () => NOW });
    await stepOf(parentServer({ [LIST]: json(eduskyForbiddenList, 403) }), storage, config);
    expect(await savedLedger(storage, eduskyAccount.id)).toEqual([]);
    expect(await savedLedger(storage, SECOND_ACCOUNT)).toEqual([]);
  });
});

/** The text of a mock of `common/users/auth` that holds an `agreements` field, for each such mock in the source. */
function authMocksWithAgreements(source: string): string[] {
  const found: string[] = [];
  for (const match of source.matchAll(/common\/users\/auth/g)) {
    const rest = source.slice(match.index);
    const end = rest.slice(1).search(/\[`(?:GET|POST) /);
    const mock = rest.slice(0, end === -1 ? 400 : Math.min(end + 1, 400));
    if (/agreements?\w*["']?\s*:/i.test(mock)) found.push(mock);
  }
  return found;
}

function sourceFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.ts$/.test(name) && /\.test\.ts$|fixtures/.test(path) ? [path] : [];
  });
}

describe("the source check: no unrealistic auth mock", () => {
  const root = fileURLToPath(new URL(".", import.meta.url));
  const self = fileURLToPath(import.meta.url);

  it("finds an `agreements` field in a mock of common/users/auth", () => {
    const bad = "[`GET ${API}common/users/auth`]: json({ id_userdata: 7, agreements: [{ id: 1 }] }),";
    const multiline = "[`GET ${API}common/users/auth`]: json({\n  id_userdata: 7,\n  userAgreements: [{ id: 1 }],\n}),";
    const good = "[`GET ${API}common/users/auth`]: json({ id_userdata: 7 }), [`GET ${API}ext/agreements/1`]: json({ id: 1 }),";
    expect(authMocksWithAgreements(bad)).toHaveLength(1);
    expect(authMocksWithAgreements(multiline)).toHaveLength(1);
    expect(authMocksWithAgreements(good)).toEqual([]);
  });

  it("has no mock of common/users/auth with an `agreements` field in the test files and fixtures", () => {
    const files = sourceFiles(root).filter((path) => path !== self);
    expect(files.length).toBeGreaterThan(5);
    const bad = files.filter((path) => authMocksWithAgreements(readFileSync(path, "utf8")).length > 0).map((path) => relative(root, path));
    expect(bad).toEqual([]);
  });

  it("has an auth fixture without an `agreements` key", () => {
    expect(Object.keys(eduskyParentAuth).filter((key) => /agreement/i.test(key))).toEqual([]);
    expect(eduskyParentAuth.roles).toEqual(["ROLE_PARENT"]);
  });
});
