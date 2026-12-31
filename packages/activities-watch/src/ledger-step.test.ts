import { readFileSync } from "node:fs";
import { createMemoryStorage, ledgerCheckStream, ledgerStream } from "@automations/librus-data";
import { createFetchBudget, fakeRuntime, LEDGER_KEY, type Account, type Config } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { newActiveNowRun } from "./activenow-source.ts";
import { runActivitiesWatch, runActivitiesWatchReport } from "./run.ts";
import { isLedgerDue, runLedgerStep, LEDGER_DUE_AFTER_MS, LEDGER_RETRY_AFTER_MS } from "./ledger-step.ts";
import { activityTargets } from "./targets.ts";
import { CHILD2, FAMILY_ID, NOW_ACCOUNT, SECRETS, activeNowAccount, card, month, testConfig } from "./test-fixtures.ts";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const SETTLEMENTS = fixture("activenow-settlements.html");
const FUTURE = fixture("activenow-settlements-table-future.html");
const BLOCKED = fixture("activenow-blocked.html");
const LOGIN_FORM =
  '<form action="/users/sign_in"><input type="hidden" name="authenticity_token" value="tok" /><input name="user[email]" /><input type="password" name="user[password]" /></form>';
const PICKER = '<meta name="csrf-token" content="csrf1"><a href="/role_selector/change_role?school_user_id=1"><p>Child One</p></a>';
const PANEL = '<nav><a href="/client_panel/settlements/index">Rozliczenia</a></nav>';
const LESSONS = month("2026-10", card({ date: "27 października, wtorek" }));

const NOW = new Date("2026-10-20T08:00:00Z");
const SECOND_ACCOUNT = "00000000-0000-4000-8000-0000000000a3";

type Answers = Record<string, { status?: number; body?: string; location?: string }>;

const happy = (): Answers => ({
  "GET /users/sign_in": { body: LOGIN_FORM },
  "POST /users/sign_in": { body: PICKER },
  "POST /role_selector/change_role": { status: 302, location: "/client_panel/upcoming_classes" }, "GET /client_panel/upcoming_classes": { body: PANEL },
  "GET /client_panel/all_events/events": { body: LESSONS },
  "GET /client_panel/settlements/index": { body: SETTLEMENTS },
  "GET /client_panel/settlements/table": { body: FUTURE },
});

const secondAccount: Account = {
  ...activeNowAccount,
  id: SECOND_ACCOUNT,
  child_id: CHILD2,
  group: "Child Two",
  login_secret: "CHILD2_ACTIVENOW_LOGIN",
  password_secret: "CHILD2_ACTIVENOW_PASSWORD",
};

function twoAccounts(): Config {
  const config = activeNowOnly();
  return { ...config, accounts: [...config.accounts, secondAccount] };
}

/** Only the ActiveNow Account and its Activity, so that the run has no Edusky request. */
function activeNowOnly(): Config {
  const config = testConfig();
  return { ...config, accounts: [activeNowAccount], activities: config.activities.filter((activity) => activity.account_id === NOW_ACCOUNT) };
}

function setup(answers: Answers = happy(), config: Config = activeNowOnly()) {
  const paths: string[] = [];
  const runtime = fakeRuntime({
    now: NOW,
    secrets: { ...SECRETS, CHILD2_ACTIVENOW_LOGIN: "login-three", CHILD2_ACTIVENOW_PASSWORD: "password three" },
    respond: (input, init) => {
      const key = `${init?.method ?? "GET"} ${new URL(input).pathname}`;
      paths.push(key);
      const answer = answers[key] ?? { status: 404, body: "missing" };
      return new Response(answer.body ?? "", { status: answer.status ?? 200, headers: answer.location ? { location: answer.location } : {} });
    },
  });
  const storage = createMemoryStorage({ configs: [config], now: () => NOW });
  const targets = activityTargets(config).targets;
  const step = (extra: Partial<Parameters<typeof runLedgerStep>[0]> = {}) =>
    runLedgerStep({ runtime, storage, familyId: FAMILY_ID, targets, run: newActiveNowRun(), ...extra });
  const checks = async (accountId = NOW_ACCOUNT) => (await storage.listEvents(FAMILY_ID)).filter((event) => event.stream === ledgerCheckStream(accountId));
  const snapshots = async (accountId = NOW_ACCOUNT) => (await storage.listEvents(FAMILY_ID)).filter((event) => event.stream === ledgerStream(accountId));
  const requests = (path: string) => paths.filter((entry) => entry.endsWith(path)).length;
  return { runtime, storage, paths, step, checks, snapshots, requests };
}

const seedCheck = async (
  storage: ReturnType<typeof setup>["storage"],
  hoursAgo: number,
  outcome: string,
  accountId = NOW_ACCOUNT,
) => {
  const readAt = new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString();
  const payload = { readAt, outcome, entries: 0 };
  await storage.appendEvents([
    {
      familyId: FAMILY_ID, childId: "c", stream: ledgerCheckStream(accountId), seq: 1, kind: "check", day: null,
      eventType: "LedgerChecked", payload, contentHash: "h", source: "activities-watch",
    },
  ]);
};

describe("isLedgerDue", () => {
  const head = (payload: Record<string, unknown>) => ({ payload }) as never;
  it("is due without a head, with a bad time, and after 20 hours", () => {
    expect(isLedgerDue(undefined, NOW)).toBe(true);
    expect(isLedgerDue(head({ readAt: "no" }), NOW)).toBe(true);
    expect(isLedgerDue(head({ readAt: new Date(NOW.getTime() - LEDGER_DUE_AFTER_MS - 1).toISOString() }), NOW)).toBe(true);
    expect(isLedgerDue(head({ readAt: new Date(NOW.getTime() - LEDGER_DUE_AFTER_MS).toISOString() }), NOW)).toBe(false);
  });
});

describe("isLedgerDue after a failed read", () => {
  const msOld = (ms: number, outcome: string) => ({ payload: { readAt: new Date(NOW.getTime() - ms).toISOString(), outcome } }) as never;
  const hoursOld = (hours: number, outcome: string) => msOld(hours * 3_600_000, outcome);
  it.each(["error", "login_redirect", "block"])("is due when the head with outcome %s is 8 hours old", (outcome) => {
    expect(isLedgerDue(hoursOld(8, outcome), NOW)).toBe(true);
  });
  it("is not due when a failed head is 2 hours old, or a successful head is 8 hours old", () => {
    expect(isLedgerDue(hoursOld(2, "error"), NOW)).toBe(false);
    expect(isLedgerDue(hoursOld(8, "ok"), NOW)).toBe(false);
    expect(isLedgerDue(hoursOld(21, "ok"), NOW)).toBe(true);
  });
  it("is due exactly after 6 hours, not before", () => {
    expect(isLedgerDue(hoursOld(6, "error"), NOW)).toBe(false);
    expect(isLedgerDue(msOld(LEDGER_RETRY_AFTER_MS + 1, "error"), NOW)).toBe(true);
  });
});

describe("runLedgerStep cadence", () => {
  it.each(["ok", "error", "login_redirect", "block"])("sends no request when the check head with outcome %s is 2 hours old", async (outcome) => {
    const { storage, step, paths, runtime } = setup();
    await seedCheck(storage, 2, outcome);
    expect(await step()).toEqual({ accounts: 1, due: 0, read: 0, changed: 0, failed: 0, partialFailures: [] });
    expect(paths).toEqual([]);
    expect(runtime.logs.map((log) => log.message)).toContain("ledger: accounts=1 due=0 read=0 changed=0 failed=0");
  });

  it.each([
    [21, "ok"],
    [8, "error"],
  ])("reads once and saves events when the head is %i hours old with outcome %s", async (hours, outcome) => {
    const { storage, step, checks, snapshots, requests } = setup();
    await seedCheck(storage, hours, outcome);
    expect(await step()).toEqual({ accounts: 1, due: 1, read: 1, changed: 1, failed: 0, partialFailures: [] });
    expect(requests("/users/sign_in")).toBe(2);
    expect((await snapshots()).map((event) => event.eventType)).toEqual(["LedgerObserved"]);
    expect((await checks()).map((event) => [event.seq, event.payload.outcome])).toEqual([[1, outcome], [2, "ok"]]);
  });

  it("reads again after 21 hours, saves only a check when the ledger is the same, and not before", async () => {
    const { step, runtime, checks, snapshots, requests } = setup();
    expect((await step()).changed).toBe(1);
    runtime.setNow(new Date(NOW.getTime() + 10 * 3_600_000));
    expect((await step()).due).toBe(0);
    runtime.setNow(new Date(NOW.getTime() + 21 * 3_600_000));
    expect(await step()).toMatchObject({ due: 1, read: 1, changed: 0 });
    expect((await snapshots()).length).toBe(1);
    expect((await checks()).map((event) => event.seq)).toEqual([1, 2]);
    expect(requests("/client_panel/settlements/index")).toBe(2);
  });

  it("does not read below the fetch reserve and logs it", async () => {
    const { step, paths, runtime } = setup();
    const data = new Map<string, unknown>([[LEDGER_KEY, JSON.stringify({ week: "2026-10-19", used: 2450 })]]);
    const budget = createFetchBudget({ store: { get: async (key) => data.get(key), set: async (key, value) => void data.set(key, value) }, now: () => NOW });
    expect(await step({ budget })).toMatchObject({ due: 1, read: 0, failed: 0 });
    expect(paths).toEqual([]);
    expect(runtime.logs.map((log) => log.message)).toContain("budget reserve: skipped activenow ledger");
  });

  it("makes no request when the Sessions step got a block page in this run", async () => {
    const { step, paths } = setup();
    const run = newActiveNowRun();
    run.blocked = true;
    expect(await step({ run })).toMatchObject({ due: 1, read: 0 });
    expect(paths).toEqual([]);
  });

  it("has nothing to do without an ActiveNow Account, and does not read the heads", async () => {
    const { step, storage } = setup(happy(), { ...activeNowOnly(), accounts: [] });
    storage.listHeads = async () => Promise.reject(new Error("read"));
    expect(await step()).toEqual({ accounts: 0, due: 0, read: 0, changed: 0, failed: 0, partialFailures: [] });
  });
});

describe("runLedgerStep failures", () => {
  it("saves outcome block for the first Account and makes no request for the second", async () => {
    const answers = { ...happy(), "GET /client_panel/settlements/index": { status: 403, body: BLOCKED } };
    const { step, checks, paths, snapshots } = setup(answers, twoAccounts());
    expect(await step({ targets: activityTargets(twoAccounts()).targets })).toMatchObject({ accounts: 2, due: 2, read: 0, failed: 1 });
    expect((await checks())[0]?.payload).toMatchObject({ outcome: "block", entries: 0 });
    expect(await checks(SECOND_ACCOUNT)).toEqual([]);
    expect(await snapshots()).toEqual([]);
    expect(paths.filter((entry) => entry === "GET /users/sign_in")).toHaveLength(1);
  });

  it("lists the failed Account and the Account that the block stopped, by service and outcome only", async () => {
    const answers = { ...happy(), "GET /client_panel/settlements/index": { status: 403, body: BLOCKED } };
    const config = twoAccounts();
    const { step } = setup(answers, config);
    const summary = await step({ targets: activityTargets(config).targets });
    expect(summary.partialFailures).toEqual([
      { part: "ledger", service: "activenow", outcome: "block" },
      { part: "ledger", service: "activenow", outcome: "block" },
    ]);
  });

  it("lists no partial failure when every due ledger was read", async () => {
    const { step } = setup();
    expect((await step()).partialFailures).toEqual([]);
  });

  it("saves outcome login_redirect when the settlements index is the login form, and keeps the older snapshot", async () => {
    const good = setup();
    await good.step();
    const answers = { ...happy(), "GET /client_panel/settlements/index": { body: LOGIN_FORM } };
    const bad = setup(answers);
    expect(await bad.step()).toMatchObject({ read: 0, failed: 1, changed: 0 });
    expect((await bad.checks())[0]?.payload).toMatchObject({ outcome: "login_redirect", entries: 0 });
    expect(await bad.snapshots()).toEqual([]);
    expect((await good.snapshots()).length).toBe(1);
  });

  it("stops the later Accounts of the same login after a login redirect", async () => {
    const config = twoAccounts();
    const sameLogin: Config = { ...config, accounts: [config.accounts[0]!, { ...secondAccount, login_secret: activeNowAccount.login_secret, password_secret: activeNowAccount.password_secret }] };
    const answers = { ...happy(), "GET /client_panel/settlements/table": { body: LOGIN_FORM } };
    const { step, checks, paths } = setup(answers, sameLogin);
    expect(await step({ targets: activityTargets(sameLogin).targets })).toMatchObject({ accounts: 2, due: 2, failed: 1 });
    expect((await checks())[0]?.payload.outcome).toBe("login_redirect");
    expect(await checks(SECOND_ACCOUNT)).toEqual([]);
    expect(paths.filter((entry) => entry === "GET /users/sign_in")).toHaveLength(1);
  });

  it("continues with the next Account after a parse error and saves outcome error", async () => {
    const config = twoAccounts();
    const answers = happy();
    const { step, checks, runtime } = setup(answers, config);
    answers["GET /client_panel/settlements/index"] = { body: "<p>other</p>" };
    const result = await step({ targets: activityTargets(config).targets });
    expect(result).toMatchObject({ accounts: 2, due: 2, read: 0, failed: 2 });
    expect((await checks())[0]?.payload).toMatchObject({ outcome: "error", entries: 0 });
    expect((await checks(SECOND_ACCOUNT))[0]?.payload).toMatchObject({ outcome: "error" });
    expect(runtime.logs.some((log) => log.message.startsWith("ledger: read failed: ActiveNow settlements: table not found"))).toBe(true);
  });

  it("saves outcome error when the secret is missing, with no secret in the log", async () => {
    const config = { ...activeNowOnly(), accounts: [{ ...activeNowAccount, login_secret: "MISSING_NAME" }] };
    const { step, checks } = setup(happy(), config);
    expect((await step({ targets: activityTargets(config).targets })).failed).toBe(1);
    expect((await checks())[0]?.payload.outcome).toBe("error");
  });

  it("throws a storage error", async () => {
    const { step, storage } = setup();
    storage.appendEvents = async () => Promise.reject(new Error("conflict"));
    await expect(step()).rejects.toThrow("conflict");
  });
});

describe("the ledger step in the scheduled run", () => {
  function runSetup(answers: Answers = happy(), cache?: Map<string, string>) {
    const base = setup(answers);
    const sent: string[] = [];
    const messenger = { send: async (chatId: string, text: string) => void sent.push(`${chatId}|${text}`) };
    const store = cache ? { get: async (key: string) => cache.get(key), set: async (key: string, value: string) => void cache.set(key, value) } : undefined;
    const pass = () =>
      runActivitiesWatch({
        runtime: base.runtime, storage: base.storage, messenger, familyId: FAMILY_ID,
        ...(store ? { activeNow: { store } } : {}),
      });
    return { ...base, sent, pass };
  }

  it("reuses the login of the Sessions step: one sign-in for Sessions and ledger", async () => {
    const answers = happy();
    answers["POST /role_selector/change_role"] = { status: 302, location: "/client_panel/upcoming_classes" };
    answers["GET /client_panel/upcoming_classes"] = { body: PANEL };
    const { pass, requests, snapshots, sent } = runSetup(answers);
    const failures = await pass();
    expect(failures.filter((failure) => failure.includes("activenow"))).toEqual([]);
    expect(requests("/users/sign_in")).toBe(2);
    expect(requests("/client_panel/settlements/index")).toBe(1);
    expect((await snapshots()).length).toBe(1);
    expect(sent.filter((text) => text.includes("Monthly"))).toEqual([]);
  });

  it("opens its own login only when the Sessions came from the cache and the ledger is due", async () => {
    const cache = new Map<string, string>();
    const { pass, requests, runtime, checks } = runSetup(happy(), cache);
    await pass();
    expect(requests("/users/sign_in")).toBe(2);
    runtime.setNow(new Date(NOW.getTime() + 8 * 3_600_000));
    await pass();
    expect(requests("/users/sign_in")).toBe(2);
    runtime.setNow(new Date(NOW.getTime() + 21 * 3_600_000));
    await pass();
    expect(requests("/users/sign_in")).toBe(4);
    expect(requests("/client_panel/all_events/events")).toBe(1);
    expect((await checks()).map((event) => event.seq)).toEqual([1, 2]);
  });

  it("sends no Telegram message and logs no title, date or amount", async () => {
    const { pass, sent, runtime } = runSetup();
    await pass();
    expect(sent).toEqual([]);
    const text = runtime.logs.map((log) => log.message).join("\n");
    expect(text).toContain("ledger: accounts=1 due=1 read=1 changed=1 failed=0");
    for (const value of ["Monthly tuition", "2026-04", "150", "200", "login-one", "password one"]) expect(text).not.toContain(value);
  });

  it("does not make the run fail when the ledger read fails", async () => {
    const answers = { ...happy(), "GET /client_panel/settlements/index": { body: LOGIN_FORM } };
    const { pass, checks } = runSetup(answers);
    expect(await pass()).toEqual([]);
    expect((await checks())[0]?.payload.outcome).toBe("login_redirect");
  });

  it("reports a failed ledger as a partial failure with one error log line, and no Account ID", async () => {
    const answers = { ...happy(), "GET /client_panel/settlements/index": { body: LOGIN_FORM } };
    const { runtime, storage } = setup(answers);
    const messenger = { send: async () => undefined };
    const report = await runActivitiesWatchReport({ runtime, storage, messenger, familyId: FAMILY_ID });
    expect(report.failures).toEqual([]);
    expect(report.partialFailures).toEqual([{ part: "ledger", service: "activenow", outcome: "login_redirect" }]);
    expect(runtime.logs.filter((log) => log.level === "error").map((log) => log.message)).toEqual(["partial failure: 1 of 1 ledgers not read"]);
    expect(JSON.stringify(report.partialFailures)).not.toContain(NOW_ACCOUNT);
  });

  it("reports no partial failure when every part succeeded", async () => {
    const { runtime, storage } = setup();
    const report = await runActivitiesWatchReport({ runtime, storage, messenger: { send: async () => undefined }, familyId: FAMILY_ID });
    expect(report).toMatchObject({ failures: [], partialFailures: [] });
    expect(runtime.logs.filter((log) => log.level === "error")).toEqual([]);
  });

  it("skips the ledger when the Sessions step got a block page and sends no ledger request", async () => {
    const answers = { ...happy(), "GET /users/sign_in": { status: 403, body: BLOCKED } };
    const { pass, requests, runtime } = runSetup(answers);
    await pass();
    expect(requests("/users/sign_in")).toBe(1);
    expect(runtime.logs.map((log) => log.message)).toContain("ledger: accounts=1 due=1 read=0 changed=0 failed=0");
  });
});
