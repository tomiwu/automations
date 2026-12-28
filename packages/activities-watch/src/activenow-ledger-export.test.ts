import { readFileSync } from "node:fs";
import { createMemoryStorage } from "@automations/librus-data";
import { countFetches, fakeRuntime, type Account, type Config } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { activenowLedgerExport, fromDay } from "./activenow-ledger-export.ts";
import { CHILD2, FAMILY_ID, NOW_ACCOUNT, SECRETS, activeNowAccount, readOnlyStorage, testConfig } from "./test-fixtures.ts";

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const SETTLEMENTS = fixture("activenow-settlements.html");
const FUTURE = fixture("activenow-settlements-table-future.html");
const BLOCKED = fixture("activenow-blocked.html");
const LOGIN_FORM =
  '<form action="/users/sign_in"><input type="hidden" name="authenticity_token" value="tok" /><input name="user[email]" /><input type="password" name="user[password]" /></form>';
const PICKER = '<meta name="csrf-token" content="csrf1"><a href="/role_selector/change_role?school_user_id=1"><p>Child One</p></a><a href="/role_selector/change_role?school_user_id=2"><p>Child Two</p></a>';
const PANEL = '<nav><a href="/client_panel/settlements/index">Rozliczenia</a></nav>';

type Answers = Record<string, { status?: number; body?: string; location?: string }>;

const happy = (): Answers => ({
  "GET /users/sign_in": { body: LOGIN_FORM },
  "POST /users/sign_in": { body: PICKER },
  "POST /role_selector/change_role": { status: 302, location: "/client_panel/upcoming_classes" }, "GET /client_panel/upcoming_classes": { body: PANEL },
  "GET /client_panel/settlements/index": { body: SETTLEMENTS },
  "GET /client_panel/settlements/table": { body: FUTURE },
});

const second: Account = {
  ...activeNowAccount,
  id: "00000000-0000-4000-8000-0000000000a3",
  child_id: CHILD2,
  group: "Child Two",
  login_secret: "CHILD2_ACTIVENOW_LOGIN",
  password_secret: "CHILD2_ACTIVENOW_PASSWORD",
};

const disabled: Account = { ...second, id: "00000000-0000-4000-8000-0000000000a4", enabled: false };

function config(...extra: Account[]): Config {
  const base = testConfig();
  return { ...base, accounts: [activeNowAccount, ...extra, base.accounts[1]!] };
}

function setup(answers: Answers = happy(), cfg: Config = config()) {
  const paths: string[] = [];
  const runtime = fakeRuntime({
    now: new Date("2026-04-20T10:00:00Z"),
    secrets: { ...SECRETS, CHILD2_ACTIVENOW_LOGIN: "login-three", CHILD2_ACTIVENOW_PASSWORD: "password three" },
    respond: (input, init) => {
      const key = `${init?.method ?? "GET"} ${new URL(input).pathname}`;
      paths.push(key);
      const answer = answers[key] ?? { status: 404, body: "missing" };
      return new Response(answer.body ?? "", { status: answer.status ?? 200, headers: answer.location ? { location: answer.location } : {} });
    },
  });
  const counter = countFetches(runtime.fetch);
  const deps = { runtime: { ...runtime, fetch: counter.fetch }, storage: readOnlyStorage(cfg), familyId: FAMILY_ID, counter };
  return { deps, paths, runtime };
}

describe("fromDay", () => {
  it("is the first day of the month monthsBack - 1 months back, over a year end", () => {
    expect(fromDay("2026-04-20", 1)).toBe("2026-04-01");
    expect(fromDay("2026-04-20", 3)).toBe("2026-02-01");
    expect(fromDay("2026-02-10", 3)).toBe("2025-12-01");
    expect(fromDay("2026-01-10", 6)).toBe("2025-08-01");
  });
});

describe("activenowLedgerExport", () => {
  it("gives entries from the window with upcoming marks, the banner and the PayU-only transfer", async () => {
    const { deps } = setup();
    const result = await activenowLedgerExport(deps, { monthsBack: 1 });
    expect(result.today).toBe("2026-04-20");
    expect(result.from).toBe("2026-04-01");
    const [account] = result.accounts;
    expect(account).toMatchObject({
      accountId: NOW_ACCOUNT, child: "Child One", group: "Child One", error: null, outcome: "ok", olderEntries: 0,
      banner: { debt: false, debtAmount: null },
      transfer: { paymentUrl: "https://activenow.example.org/client_panel/settlements", payuOnly: true },
    });
    expect(account?.entries).toEqual([
      { date: "2026-04-01", title: "Monthly tuition April", amount: 15000, kind: "charge", upcoming: false },
      { date: "2026-04-10", title: "Bank transfer April", amount: 15000, kind: "payment", upcoming: false },
      { date: "2026-05-01", title: "Monthly tuition May", amount: 20000, kind: "charge", upcoming: true },
      { date: "2026-06-01", title: "Monthly tuition June", amount: 20000, kind: "charge", upcoming: true },
    ]);
    expect(result.fetches?.total).toBe(6);
  });

  it("counts the rows before the window as olderEntries, and defaults to three months", async () => {
    const { deps } = setup(happy(), config());
    const result = await activenowLedgerExport({ ...deps, runtime: { ...deps.runtime, now: () => new Date("2026-05-20T10:00:00Z") } });
    expect(result.from).toBe("2026-03-01");
    const narrow = await activenowLedgerExport({ ...deps, runtime: { ...deps.runtime, now: () => new Date("2026-06-20T10:00:00Z") } }, { monthsBack: 1 });
    expect(narrow.accounts[0]?.olderEntries).toBe(3);
    expect(narrow.accounts[0]?.entries.map((entry) => entry.date)).toEqual(["2026-06-01"]);
  });

  it("reads only enabled ActiveNow Accounts", async () => {
    const { deps } = setup(happy(), config(second, disabled));
    const result = await activenowLedgerExport(deps, {});
    expect(result.accounts.map((account) => account.accountId)).toEqual([NOW_ACCOUNT, second.id]);
  });

  it.each([{ monthsBack: 0 }, { monthsBack: 7 }, { monthsBack: 1.5 }, { monthsBack: "3" }, { other: 1 }, []])(
    "rejects bad input %j with no fetch",
    async (input) => {
      const { deps, paths } = setup();
      await expect(activenowLedgerExport(deps, input)).rejects.toThrow();
      expect(paths).toEqual([]);
      expect(deps.counter.count().total).toBe(0);
    },
  );

  it("stops the later Accounts after a block page", async () => {
    const answers = { ...happy(), "GET /client_panel/settlements/index": { status: 403, body: BLOCKED } };
    const { deps, paths } = setup(answers, config(second));
    const result = await activenowLedgerExport(deps);
    expect(result.accounts.map((account) => account.outcome)).toEqual(["block", "block"]);
    expect(result.accounts[1]?.error).toContain("not read");
    expect(paths.filter((entry) => entry === "GET /users/sign_in")).toHaveLength(1);
  });

  it("gives the login redirect outcome and stops the later Accounts", async () => {
    const answers = { ...happy(), "GET /client_panel/settlements/table": { body: LOGIN_FORM } };
    const { deps } = setup(answers, config(second));
    const result = await activenowLedgerExport(deps);
    expect(result.accounts.map((account) => account.outcome)).toEqual(["login_redirect", "login_redirect"]);
    expect(result.accounts[0]?.entries).toEqual([]);
  });

  it("reports another error for one Account and reads the next Account", async () => {
    const answers = happy();
    let calls = 0;
    const base = setup(answers, config(second));
    const respond = base.runtime.fetch;
    base.deps.runtime.fetch = async (input, init) => {
      if (new URL(input).pathname === "/client_panel/settlements/index" && (calls += 1) === 1) return new Response("<p>x</p>");
      return respond(input, init);
    };
    const result = await activenowLedgerExport(base.deps);
    expect(result.accounts.map((account) => account.outcome)).toEqual(["error", "ok"]);
    expect(result.accounts[0]?.error).toContain("table not found");
  });

  it("writes nothing to storage", async () => {
    const { deps } = setup();
    // readOnlyStorage throws on any call other than loadConfig.
    await expect(activenowLedgerExport(deps)).resolves.toBeDefined();
    const memory = createMemoryStorage({ configs: [config()] });
    await activenowLedgerExport({ ...deps, storage: memory });
    expect(await memory.listEvents(FAMILY_ID)).toEqual([]);
    expect(await memory.listHeads(FAMILY_ID)).toEqual([]);
  });
});
