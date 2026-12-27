import { readFileSync } from "node:fs";
import { fakeRuntime } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { LedgerReadFailure } from "./ledger-failure.ts";
import { parseSaldo, readMondoLedger } from "./mondo-ledger.ts";
import { createHttp } from "./http.ts";
import { activityTargets, type ActivityTarget } from "./targets.ts";
import { activeNowAccount, choirActivity, testConfig } from "./test-fixtures.ts";

const ORIGIN = "https://mondo.example.org";
const MONDO_ACCOUNT = "00000000-0000-4000-8000-0000000000a3";
const SECRETS = { CHILD1_MONDO_LOGIN: "child@example.org", CHILD1_MONDO_PASSWORD: "pass&word" };
const picker = (selected: boolean): string =>
  `<button ${selected ? "" : `onclick="window.location.href='/auth/set-student/h-one'"`}><img src="/parent/photo-children/h-one?r=1"><span>Child One</span></button>`;
const LOGIN_FORM = '<form><input name="login[email]"><input name="login[password]"></form>';
const saldo = (text: string): string => `<div class="saldo"><span>Saldo:</span> <strong>${text}</strong></div>`;

type Answer = { status?: number; body?: string };

function targetOf(group: string | null = "Child One"): ActivityTarget {
  const config = testConfig();
  config.accounts = [{ ...activeNowAccount, id: MONDO_ACCOUNT, service: "mondo", origin: ORIGIN, group, login_secret: "CHILD1_MONDO_LOGIN", password_secret: "CHILD1_MONDO_PASSWORD" }];
  config.activities = [{ ...choirActivity, account_id: MONDO_ACCOUNT }];
  return activityTargets(config).targets[0]!;
}

function setup(answers: Record<string, Answer>) {
  const runtime = fakeRuntime({
    secrets: SECRETS,
    now: new Date("2026-10-20T08:00:00Z"),
    respond: (input, init) => {
      const answer = answers[`${init?.method ?? "GET"} ${new URL(input).pathname}`] ?? { status: 404, body: "missing" };
      return new Response(answer.body ?? "", { status: answer.status ?? 200 });
    },
  });
  const paths = () => runtime.requests.map((r) => `${r.init?.method ?? "GET"} ${new URL(r.input).pathname}`);
  return { runtime, paths };
}

const happy = (text: string): Record<string, Answer> => ({
  "POST /login": { body: picker(true) },
  "GET /parent/xhr-saldo/h-one": { body: saldo(text) },
});

describe("parseSaldo", () => {
  it.each([
    ["-150,00 zł", -15000],
    ["0,00 zł", 0],
    ["+20,00 zł", 2000],
    ["20,5 zł", 2050],
    ["−1 234,50 zł", -123450],
    ["-0,05 zł", -5],
    ["12 zł", 1200],
  ])("reads %s as %i grosze", (text, grosze) => {
    expect(parseSaldo(saldo(text))).toBe(grosze);
  });

  it.each([
    ["Twoje saldo -50,00 PLN Ostatnia płatność: 50,00 PLN • 20.11.2026", -5000],
    ["Twoje saldo 0,00 PLN Ostatnia płatność: 50,00 PLN • 20.11.2026", 0],
    ["Twoje saldo +12,50 pln", 1250],
    ["Twoje saldo 20,00 zł Ostatnia płatność: 5,00 zł", 2000],
  ])("reads %s", (text, grosze) => {
    expect(parseSaldo(`<div>${text}</div>`)).toBe(grosze);
  });

  it("reads the real saldo fixture", () => {
    expect(parseSaldo(readFileSync(new URL("./fixtures/mondo-saldo.html", import.meta.url), "utf8"))).toBe(-5000);
  });

  it("reads the first amount when the page has no word saldo", () => {
    expect(parseSaldo("<strong>-20,00 PLN</strong> <em>5,00 zł</em>")).toBe(-2000);
  });

  it("does not take the amount of the last payment for the balance", () => {
    expect(() => parseSaldo("<p>Twoje saldo brak</p><p>Ostatnia płatność: 50,00 PLN • 20.11.2026</p>")).toThrow(/saldo not found/);
  });

  it.each(["", "<p>Hello</p>", saldo("brak"), "<html></html>"])("throws for %j", (html) => {
    expect(() => parseSaldo(html)).toThrow(/saldo not found/);
  });
});

describe("readMondoLedger", () => {
  it.each([
    ["-150,00 zł", -15000, { debt: true, debtAmount: 15000 }],
    ["0,00 zł", 0, { debt: false, debtAmount: null }],
    ["+20,00 zł", 2000, { debt: false, debtAmount: null }],
  ])("gives the snapshot of the saldo %s", async (text, balance, banner) => {
    const { runtime } = setup(happy(text));
    expect(await readMondoLedger(runtime, targetOf())).toEqual({ service: "mondo", entries: [], balance, banner, transfer: null });
  });

  it("logs in, selects the child and sends the saldo request with the XHR header", async () => {
    const { runtime, paths } = setup({ ...happy("0,00 zł"), "POST /login": { body: picker(false) }, "GET /auth/set-student/h-one": {} });
    await readMondoLedger(runtime, targetOf());
    expect(paths()).toEqual(["POST /login", "GET /auth/set-student/h-one", "GET /parent/xhr-saldo/h-one"]);
    expect(new Headers(runtime.requests[2]?.init?.headers).get("x-requested-with")).toBe("XMLHttpRequest");
  });

  it("reuses the session of the Sessions step and sends no login", async () => {
    const { runtime, paths } = setup(happy("-1,00 zł"));
    const read = await readMondoLedger(runtime, targetOf(), { http: createHttp(runtime), childHash: "h-one" });
    expect(read.balance).toBe(-100);
    expect(paths()).toEqual(["GET /parent/xhr-saldo/h-one"]);
  });

  it("gives block for HTTP 403 on the saldo", async () => {
    const { runtime } = setup({ ...happy("0,00 zł"), "GET /parent/xhr-saldo/h-one": { status: 403, body: "no" } });
    await expect(readMondoLedger(runtime, targetOf())).rejects.toMatchObject({ outcome: "block" });
  });

  it("gives block for HTTP 403 at the login", async () => {
    const { runtime } = setup({ "POST /login": { status: 403, body: "no" } });
    await expect(readMondoLedger(runtime, targetOf())).rejects.toMatchObject({ outcome: "block" });
  });

  it("gives login_redirect for a rejected login and for the login form instead of the saldo", async () => {
    const rejected = setup({ "POST /login": { body: LOGIN_FORM } });
    await expect(readMondoLedger(rejected.runtime, targetOf())).rejects.toMatchObject({ outcome: "login_redirect" });
    const redirect = setup({ ...happy("0,00 zł"), "GET /parent/xhr-saldo/h-one": { body: LOGIN_FORM } });
    await expect(readMondoLedger(redirect.runtime, targetOf())).rejects.toMatchObject({ outcome: "login_redirect" });
    const unauthorised = setup({ ...happy("0,00 zł"), "GET /parent/xhr-saldo/h-one": { status: 401, body: "" } });
    await expect(readMondoLedger(unauthorised.runtime, targetOf())).rejects.toMatchObject({ outcome: "login_redirect" });
  });

  it("gives error for a bad status, an empty page, an unparseable page and a missing child", async () => {
    const answers: Record<string, Answer>[] = [
      { ...happy("0,00 zł"), "GET /parent/xhr-saldo/h-one": { status: 500, body: "x" } },
      { ...happy("0,00 zł"), "GET /parent/xhr-saldo/h-one": { body: "" } },
      { ...happy("0,00 zł"), "GET /parent/xhr-saldo/h-one": { body: "<p>Other</p>" } },
      { "POST /login": { body: "<button>Other</button>" } },
    ];
    for (const set of answers) {
      const { runtime } = setup(set);
      const error = await readMondoLedger(runtime, targetOf()).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(LedgerReadFailure);
      expect(error).toMatchObject({ outcome: "error" });
    }
  });

  it("uses the name of the Child when the Account has no group", async () => {
    const { runtime } = setup(happy("0,00 zł"));
    expect((await readMondoLedger(runtime, targetOf(null))).balance).toBe(0);
  });

  it("does not put the saldo or a secret in an error text", async () => {
    const { runtime } = setup({ ...happy("0,00 zł"), "GET /parent/xhr-saldo/h-one": { status: 500, body: "-150,00 zł pass&word" } });
    const error = (await readMondoLedger(runtime, targetOf()).catch((reason: unknown) => reason)) as Error;
    expect(error.message).not.toMatch(/150|pass/);
  });

  it("hides the Child name and the host in the error text of a missing child", async () => {
    const { runtime } = setup({ "POST /login": { body: "<button>Other</button>" } });
    const error = (await readMondoLedger(runtime, targetOf()).catch((reason: unknown) => reason)) as Error;
    expect(error.message).toBe("Mondo: child <hidden> not found in the parent panel");
  });
});

describe("parseSaldo zero", () => {
  it("reads -0,00 zł as a positive zero", () => {
    expect(Object.is(parseSaldo(saldo("-0,00 zł")), 0)).toBe(true);
  });
});
