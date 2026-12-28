import { readFileSync } from "node:fs";
import { countFetches, fakeRuntime } from "@automations/shared";
import { describe, expect, it } from "vitest";
import {
  ledgerColourOf,
  mergeLedgerRows,
  parseLedger,
  parseLedgerDate,
  readActiveNowLedger,
} from "./activenow-ledger.ts";
import { asPanel } from "./activenow-landing.ts";
import { ACTIVE_NOW_BLOCK, ActiveNowLoginRedirectError } from "./activenow-source.ts";
import { createHttp } from "./http.ts";

const settlements = readFileSync(new URL("./fixtures/activenow-settlements.html", import.meta.url), "utf8");
const future = readFileSync(new URL("./fixtures/activenow-settlements-table-future.html", import.meta.url), "utf8");
const blocked = readFileSync(new URL("./fixtures/activenow-blocked.html", import.meta.url), "utf8");

const ORIGIN = "https://activenow.example.org";

describe("ledgerColourOf", () => {
  it("reads the pill token and mobile classes", () => {
    expect(ledgerColourOf("group rounded-full red", "")).toBe("red");
    expect(ledgerColourOf("", "font-semibold text-green-dark")).toBe("green");
    expect(ledgerColourOf("group", "other")).toBeNull();
  });
});

describe("parseLedgerDate", () => {
  it("reads a Polish date", () => {
    expect(parseLedgerDate("1 maja 2026")).toBe("2026-05-01");
  });
  it("reads DD.MM.YYYY", () => {
    expect(parseLedgerDate("15.04.2026")).toBe("2026-04-15");
  });
  it("gives undefined for a text that is no date", () => {
    expect(parseLedgerDate("1 foo 2026")).toBeUndefined();
    expect(parseLedgerDate("soon")).toBeUndefined();
  });
});

describe("parseLedger", () => {
  it("reads all desktop rows, banner and kinds", () => {
    const ledger = parseLedger(settlements);
    expect(ledger.banner).toEqual({ debt: false, debtAmount: undefined });
    expect(ledger.rows).toEqual([
      { date: "2026-04-01", title: "Monthly tuition April", amount: 15000, kind: "charge" },
      { date: "2026-04-10", title: "Bank transfer April", amount: 15000, kind: "payment" },
      { date: "2026-05-01", title: "Monthly tuition May", amount: 20000, kind: "charge" },
    ]);
  });

  it("merges future rows that are not on the index page", () => {
    const rows = mergeLedgerRows(parseLedger(settlements).rows, parseLedger(future, true).rows);
    expect(rows).toHaveLength(4);
    expect(rows[3]).toMatchObject({ date: "2026-06-01", kind: "charge", amount: 20000 });
  });

  it("does not repeat a row that is on both pages", () => {
    const rows = parseLedger(settlements).rows;
    expect(mergeLedgerRows(rows, rows)).toHaveLength(3);
  });

  it("needs fragment mode for the table answer, which has no table target", () => {
    expect(() => parseLedger(future)).toThrow("table not found");
    expect(parseLedger(future, true).rows).toHaveLength(1);
  });

  it("reads an empty table answer as no rows", () => {
    expect(parseLedger("", true).rows).toEqual([]);
  });

  it("reads no debt when the banner has only the danger variant class", () => {
    expect(settlements).toContain("[&.danger]:border-red");
    expect(parseLedger(settlements).banner.debt).toBe(false);
  });

  it("lets the colour decide for an amount without a sign", () => {
    const unsigned = settlements.replace(/red "><p>-150 zł<\/p>/, 'red "><p>150 zł</p>').replace(">-150 zł</div>", ">150 zł</div>");
    expect(parseLedger(unsigned).rows[0]).toMatchObject({ kind: "charge", amount: 15000 });
  });

  it("does not take the desktop:hidden mobile card for a desktop row", () => {
    expect(parseLedger(settlements).rows).toHaveLength(3);
  });

  it("throws when the table is missing", () => {
    expect(() => parseLedger("<p>empty</p>")).toThrow("table not found");
  });

  it("throws when the header is missing", () => {
    const bad = settlements.replace("Data</div><div>Tytuł</div><div>Kwota", "Col</div><div>Col</div><div>Col");
    expect(() => parseLedger(bad)).toThrow("table header not found");
  });

  it("throws when desktop and mobile counts differ", () => {
    const bad = settlements.replace(
      '<div class="desktop:hidden border rounded-xl p-3">\n          <div>Monthly tuition May</div>',
      "",
    );
    expect(() => parseLedger(bad)).toThrow("desktop and mobile row counts differ");
  });

  it("throws when colour and sign disagree", () => {
    const bad = settlements.replace('green "><div><p>150 zł</p>', 'red "><div><p>+150 zł</p>');
    expect(() => parseLedger(bad)).toThrow("colour and sign disagree");
  });

  it("reads the real nested pill wrapper", () => {
    expect(settlements).toContain('<div class="w-24 flex-none"><div class="group w-fit rounded-full');
    expect(parseLedger(settlements).rows.map((row) => row.kind)).toEqual(["charge", "payment", "charge"]);
  });

  it("reads a pill that has no wrapper", () => {
    const flat = settlements.replace(/<div class="w-24 flex-none">(<div class="group[^>]*>)<div>(<p>[^<]*<\/p>)<\/div><\/div><\/div>/g, "$1$2</div>");
    expect(flat).not.toContain("w-24 flex-none\"><div class=\"group");
    expect(parseLedger(flat).rows).toHaveLength(3);
  });

  it("names a missing date", () => {
    const bad = settlements.replace("1 kwietnia 2026</div>", "soon</div>");
    expect(() => parseLedger(bad)).toThrow("date not found");
  });

  it("names a missing amount", () => {
    const bad = settlements.replace("<p>-150 zł</p></div></div></div>", "<p>brak</p></div></div></div>");
    expect(() => parseLedger(bad)).toThrow("amount not found");
  });

  it("names a missing colour", () => {
    const bad = settlements.replace('green-light red "><div><p>-150', 'green-light "><div><p>-150');
    expect(() => parseLedger(bad)).toThrow("colour not found");
    expect(() => parseLedger(bad)).not.toThrow("colour and sign disagree");
  });

  it("reads a debt banner with an amount", () => {
    const debt = settlements.replace('rounded-xl p-4 "', 'rounded-xl p-4 danger"').replace("Brak zaległości", "1 200 zł zaległości");
    expect(parseLedger(debt).banner).toEqual({ debt: true, debtAmount: 120000 });
  });

  it("reads an ISO date in a desktop row", () => {
    expect(parseLedger(settlements.replace("1 kwietnia 2026", "2026-04-01")).rows[0]?.date).toBe("2026-04-01");
  });
});

const LOGIN_FORM =
  '<form action="/users/sign_in"><input type="hidden" name="authenticity_token" value="tok" /><input name="user[email]" /><input type="password" name="user[password]" /></form>';
const PICKER = '<meta name="csrf-token" content="csrf1"><a href="/role_selector/change_role?school_user_id=1"><p>Child One</p></a>';
const PANEL = `<nav><a href="/client_panel/settlements/index">Rozliczenia</a></nav>`;
const SECRETS = { login: "u", password: "p" };

type Answers = Record<string, { status?: number; body?: string; location?: string }>;

function setup(overrides: Answers = {}) {
  const answers: Answers = {
    "GET /users/sign_in": { status: 200, body: LOGIN_FORM },
    "POST /users/sign_in": { status: 200, body: PICKER },
    "POST /role_selector/change_role": { status: 302, location: "/client_panel/upcoming_classes" }, "GET /client_panel/upcoming_classes": { body: PANEL },
    "GET /client_panel/settlements/index": { status: 200, body: settlements },
    "GET /client_panel/settlements/table": { status: 200, body: future },
    ...overrides,
  };
  const paths: string[] = [];
  const runtime = fakeRuntime({
    secrets: { LOGIN: "u", PASS: "p" },
    respond: (input, init) => {
      const key = `${init?.method ?? "GET"} ${new URL(input).pathname}`;
      paths.push(key);
      const answer = answers[key] ?? { status: 404, body: "missing" };
      return new Response(answer.body ?? "", { status: answer.status ?? 200, headers: answer.location ? { location: answer.location } : {} });
    },
  });
  const counter = countFetches(runtime.fetch);
  return { http: createHttp({ ...runtime, fetch: counter.fetch }), counter, paths };
}

describe("readActiveNowLedger", () => {
  it("sends the six ActiveNow requests (the profile choice redirects to the panel) on one session and gives the neutral snapshot", async () => {
    const { http, counter } = setup();
    const read = await readActiveNowLedger(http, ORIGIN, SECRETS, "Child One");
    expect(counter.count().total).toBe(6);
    expect(read.service).toBe("activenow");
    expect(read.banner).toEqual({ debt: false, debtAmount: null });
    expect(read.entries.map((entry) => entry.date)).toEqual(["2026-04-01", "2026-04-10", "2026-05-01", "2026-06-01"]);
    expect(read.transfer).toEqual({ paymentUrl: `${ORIGIN}/client_panel/settlements`, payuOnly: true });
  });

  it("gives the same keys for two reads of the same fixture", async () => {
    const first = await readActiveNowLedger(setup().http, ORIGIN, SECRETS, "Child One");
    const second = await readActiveNowLedger(setup().http, ORIGIN, SECRETS, "Child One");
    expect(first.entries.map((entry) => entry.key)).toEqual(second.entries.map((entry) => entry.key));
    expect(new Set(first.entries.map((entry) => entry.key)).size).toBe(4);
  });

  it("keeps two identical rows of the upcoming table and gives them different keys", async () => {
    const row = future.slice(future.indexOf('  <div class="hidden desktop:flex items-start">'), future.lastIndexOf("</div>"));
    const doubled = future.replace(row, row + row);
    const { http } = setup({ "GET /client_panel/settlements/table": { status: 200, body: doubled } });
    const read = await readActiveNowLedger(http, ORIGIN, SECRETS, "Child One");
    const june = read.entries.filter((entry) => entry.date === "2026-06-01");
    expect(june).toHaveLength(2);
    expect(june[0]?.key).not.toBe(june[1]?.key);
    expect(june[1]?.key.endsWith("#2")).toBe(true);
  });

  it("uses the open session and sends no login request", async () => {
    const { http, paths } = setup();
    await readActiveNowLedger(http, ORIGIN, null, "Child One", { panel: asPanel({ html: PANEL, finalUrl: `${ORIGIN}/client_panel/upcoming_classes` })! });
    expect(paths).toEqual(["GET /client_panel/settlements/index", "GET /client_panel/settlements/table"]);
  });

  it("needs a login or an open session", async () => {
    await expect(readActiveNowLedger(setup().http, ORIGIN, null, null)).rejects.toThrow("no login");
  });

  it("stops after a block page", async () => {
    const { http } = setup({ "GET /client_panel/settlements/index": { status: 403, body: blocked } });
    await expect(readActiveNowLedger(http, ORIGIN, SECRETS, "Child One")).rejects.toThrow(ACTIVE_NOW_BLOCK);
  });

  it("throws the redirect error when the settlements index is the login form", async () => {
    const { http } = setup({ "GET /client_panel/settlements/index": { status: 200, body: LOGIN_FORM } });
    await expect(readActiveNowLedger(http, ORIGIN, SECRETS, "Child One")).rejects.toBeInstanceOf(ActiveNowLoginRedirectError);
  });

  it("throws the redirect error when the future table is the login form", async () => {
    const { http } = setup({ "GET /client_panel/settlements/table": { status: 200, body: LOGIN_FORM } });
    await expect(readActiveNowLedger(http, ORIGIN, SECRETS, "Child One")).rejects.toBeInstanceOf(ActiveNowLoginRedirectError);
  });

  it("throws the redirect error when the page after the login is the login form", async () => {
    const { http } = setup({ "POST /users/sign_in": { status: 200, body: LOGIN_FORM } });
    await expect(readActiveNowLedger(http, ORIGIN, SECRETS, "Child One")).rejects.toBeInstanceOf(ActiveNowLoginRedirectError);
  });
});
