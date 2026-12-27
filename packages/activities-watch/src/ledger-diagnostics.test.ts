import { readFileSync } from "node:fs";
import { createMemoryStorage, ledgerCheckStream } from "@automations/librus-data";
import { fakeRuntime, type Account, type Config } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { parseLedger } from "./activenow-ledger.ts";
import { newActiveNowRun } from "./activenow-source.ts";
import { createEduskyLedgerReader } from "./edusky-ledger.ts";
import { createHttp } from "./http.ts";
import { contentTypeMark, describeResponse, htmlTagShape, jsonKeyShape, responseShape } from "./ledger-diagnostics.ts";
import { diagnosticsOf, LedgerParseError } from "./ledger-failure.ts";
import { runLedgerStep } from "./ledger-step.ts";
import { readMondoLedger } from "./mondo-ledger.ts";
import { activityTargets } from "./targets.ts";
import { CHILD1, FAMILY_ID, NOW_ACCOUNT, SECRETS, activeNowAccount, choirActivity, danceActivity, eduskyAccount, testConfig } from "./test-fixtures.ts";

const settlements = readFileSync(new URL("./fixtures/activenow-settlements.html", import.meta.url), "utf8");
/** Personal-data markers. No note and no log line may hold one. */
const MARKERS = ["Jan Marker", "marker@example.org", "61109010140000071219812874", "secret-marker-token", "https://marker.example.org/private", "9876,54", "Marker Street"];

describe("each cause of a bad ActiveNow row has its own message", () => {
  const cases: [string, string, string][] = [
    ["missing amount", settlements.replace('red "><p>-150 zł</p>', 'red "><p>zł</p>'), "amount missing in a row"],
    ["unrecognised colour", settlements.replace('red "><p>-150 zł</p>', 'gray "><p>-150 zł</p>'), "amount colour not recognised"],
    ["unparseable date", settlements.replace('flex-none">1 kwietnia 2026', 'flex-none">kiedyś'), "date of a row not parseable"],
    ["missing required field", settlements.replace('flex-none">1 kwietnia 2026', 'flex-none">'), "required field missing in a row"],
    ["conflict of colour and sign", settlements.replace('green "><p>150 zł</p>', 'red "><p>+150 zł</p>'), "amount colour and sign disagree"],
  ];

  it.each(cases)("%s", (_name, html, text) => {
    expect(() => parseLedger(html)).toThrow(text);
    try {
      parseLedger(html);
    } catch (error) {
      expect(error).toBeInstanceOf(LedgerParseError);
    }
  });

  it("gives five different messages", () => {
    const messages = cases.map(([, html]) => {
      try {
        parseLedger(html);
        return "";
      } catch (error) {
        return (error as Error).message;
      }
    });
    expect(new Set(messages).size).toBe(5);
  });
});

describe("describeResponse", () => {
  it("marks the content type from a short list", () => {
    expect(contentTypeMark("text/html; charset=utf-8")).toBe("text/html");
    expect(contentTypeMark("Application/JSON")).toBe("application/json");
    expect(contentTypeMark(undefined)).toBe("none");
    expect(contentTypeMark("jan marker/x")).toBe("other");
  });

  it("keeps known keys, masks other keys and drops every value", () => {
    const shape = jsonKeyShape({ id: 7, agreements: [], "Jan Marker": { iban: "61109010140000071219812874" }, "marker@example.org": "x", status: "secret-marker-token" });
    expect(shape).toContain("id:number");
    expect(shape).toContain("agreements:[]");
    expect(shape).toContain("<key>x2");
    for (const marker of MARKERS) expect(shape).not.toContain(marker);
  });

  it("keeps only known tag names and no text or attribute", () => {
    const shape = htmlTagShape('<div class="Marker Street" data-x="secret-marker-token"><p>Jan Marker</p><p>x</p><jan-marker>t</jan-marker><a href="https://marker.example.org/private">l</a></div>');
    expect(shape).toBe("div(p*2,x,a)");
  });

  it("describes status, type, length and shape, and cuts a long note", () => {
    const note = describeResponse("saldo", { status: 403, contentType: "text/html", text: "<p>Jan Marker</p>" });
    expect(note).toBe("saldo: status=403 type=text/html length=17 shape=html:p");
    expect(responseShape("")).toBe("empty");
    expect(responseShape("plain Jan Marker")).toBe("text");
    expect(describeResponse("x", { status: 200, text: JSON.stringify({ rows: Array.from({ length: 5 }, () => ({ ["k".repeat(5)]: 1 })) }) }).length).toBeLessThan(800);
  });
});

const PICKER = `<button><img src="/parent/photo-children/h-one"><span>Child One</span></button>`;
const NRB_MARK = "61109010140000071219812874";
const EDUSKY = eduskyAccount.origin;
const MONDO = "https://mondo.example.org";
const mondoAccount: Account = { ...activeNowAccount, id: "00000000-0000-4000-8000-0000000000a3", service: "mondo", origin: MONDO, group: "Child One", login_secret: "CHILD1_MONDO_LOGIN", password_secret: "CHILD1_MONDO_PASSWORD" };

type Answers = Record<string, { status?: number; body: string; type?: string }>;

function runtimeOf(answers: Answers) {
  return fakeRuntime({
    secrets: { ...SECRETS, CHILD1_MONDO_LOGIN: "mondo-one", CHILD1_MONDO_PASSWORD: "mondo pass" },
    respond: (input, init) => {
      const url = new URL(input);
      const answer = answers[`${init?.method ?? "GET"} ${url.origin}${url.pathname}`] ?? { status: 404, body: "missing" };
      return new Response(answer.body, { status: answer.status ?? 200, headers: { "content-type": answer.type ?? "text/html; charset=utf-8" } });
    },
  });
}

const eduskyLogin = (): Answers => ({
  [`GET ${EDUSKY}/core/web/external/baseconfig`]: { body: JSON.stringify({ OAuth2: { clientId: "cid", accessTokenUri: `${EDUSKY}/core/web/oauth/v2/token` } }) },
  [`GET ${EDUSKY}/core/web/oauth/v2/token`]: { body: JSON.stringify({ access_token: "secret-marker-token" }) },
});

const target = (account: Account) => {
  const config = testConfig();
  const full: Config = { ...config, accounts: [account], activities: [{ ...(account.service === "edusky" ? danceActivity : choirActivity), account_id: account.id, child_id: account.child_id }] };
  return activityTargets(full).targets[0]!;
};

const notesOf = async (run: () => Promise<unknown>): Promise<string> => {
  try {
    await run();
  } catch (error) {
    return diagnosticsOf(error).join("\n");
  }
  throw new Error("no failure");
};

function expectRedacted(text: string): void {
  for (const marker of MARKERS) expect(text).not.toContain(marker);
}

describe("redacted notes of the three readers", () => {
  it("Edusky: HTTP 403 of the list gives the status, type, length and the shape of users/auth without an agreement identifier", async () => {
    const answers: Answers = {
      ...eduskyLogin(),
      [`GET ${EDUSKY}/core/web/api/common/users/auth`]: { type: "application/json", body: JSON.stringify({ id_userdata: 7, "Jan Marker": { iban: NRB_MARK }, roles: ["marker@example.org"] }) },
      [`GET ${EDUSKY}/core/web/api/agreements`]: { status: 403, type: "text/html", body: "<html><body><h1>Forbidden Jan Marker</h1><a href='https://marker.example.org/private'>Marker Street</a></body></html>" },
    };
    const t = target(eduskyAccount);
    const text = await notesOf(() => createEduskyLedgerReader(runtimeOf(answers), [t]).read(t));
    expect(text).toContain("user: status=200 type=application/json");
    expect(text).toContain("shape=json:{id_userdata:number,roles:[string]x1,<key>x1:{iban:string}}");
    expect(text).toContain("agreements: status=403 type=text/html length=");
    expect(text).toContain("shape=html:html(head,body(h1,a))");
    expectRedacted(text);
  });

  it("Edusky: does not write the users/auth shape when it holds agreement identifiers", async () => {
    const answers: Answers = {
      ...eduskyLogin(),
      [`GET ${EDUSKY}/core/web/api/common/users/auth`]: { type: "application/json", body: JSON.stringify({ agreements: [{ id: 1 }] }) },
      [`GET ${EDUSKY}/core/web/api/ext/agreements/1`]: { type: "application/json", body: JSON.stringify({ unknown: 1 }) },
      [`GET ${EDUSKY}/core/web/api/ext/agreementinvoicesbalance`]: { type: "application/json", body: JSON.stringify({ other: 1 }) },
    };
    const t = target(eduskyAccount);
    const text = await notesOf(() => createEduskyLedgerReader(runtimeOf(answers), [t]).read(t));
    expect(text).not.toContain("user:");
    expect(text).toContain("agreement: status=200");
    expect(text).toContain("balance: status=200");
    expect(text).toContain("<key>x1:number");
  });

  it("Edusky: keeps the users/auth shape without an agreement identifier when a later agreement read fails", async () => {
    const answers: Answers = {
      ...eduskyLogin(),
      [`GET ${EDUSKY}/core/web/api/common/users/auth`]: { type: "application/json", body: JSON.stringify({ id_userdata: 7, "Jan Marker": { iban: NRB_MARK } }) },
      [`GET ${EDUSKY}/core/web/api/agreements`]: { type: "application/json", body: JSON.stringify({ data: [{ id: 1 }] }) },
      [`GET ${EDUSKY}/core/web/api/ext/agreements/1`]: { status: 403, type: "text/html", body: "<p>Forbidden Jan Marker</p>" },
    };
    const t = target(eduskyAccount);
    const text = await notesOf(() => createEduskyLedgerReader(runtimeOf(answers), [t]).read(t));
    expect(text).toContain("agreement: status=403 type=text/html");
    expect(text).toContain("user: status=200 type=application/json");
    expect(text).toContain("shape=json:{id_userdata:number,<key>x1:{iban:string}}");
    expectRedacted(text);
  });

  it("Mondo: a saldo page without an amount gives the note", async () => {
    const answers: Answers = { [`GET ${MONDO}/parent/xhr-saldo/h-one`]: { body: "<div><span>Saldo Jan Marker</span><p>marker@example.org Marker Street</p></div>" } };
    const t = target(mondoAccount);
    const shared = { http: createHttp(runtimeOf(answers)), childHash: "h-one" };
    const text = await notesOf(() => readMondoLedger(runtimeOf(answers), t, shared));
    expect(text).toBe("saldo: status=200 type=text/html length=79 shape=html:div(span,p)");
    expectRedacted(text);
  });

  it("Mondo: HTTP 403 gives the status", async () => {
    const answers: Answers = { [`GET ${MONDO}/parent/xhr-saldo/h-one`]: { status: 403, body: "Forbidden Jan Marker", type: "text/plain" } };
    const t = target(mondoAccount);
    const shared = { http: createHttp(runtimeOf(answers)), childHash: "h-one" };
    expect(await notesOf(() => readMondoLedger(runtimeOf(answers), t, shared))).toBe("saldo: status=403 type=text/plain length=20 shape=text");
  });
});

describe("the log of the ledger step", () => {
  const LOGIN_FORM = '<form><input type="hidden" name="authenticity_token" value="tok" /><input type="password" name="user[password]" /></form>';
  const PAGE = `<nav><a href="/client_panel/settlements/index">Rozliczenia</a></nav>`;
  const BAD = `<div data-client-panel-page-settlements-target="table"><p>Jan Marker marker@example.org</p></div>`;

  async function failedStep() {
    const config: Config = { ...testConfig(), accounts: [activeNowAccount], activities: [choirActivity] };
    const answers: Record<string, string> = {
      "GET /users/sign_in": LOGIN_FORM,
      "POST /users/sign_in": '<meta name="csrf-token" content="c"><a href="/role_selector/change_role?school_user_id=1"><p>Child One</p></a>',
      "POST /role_selector/change_role": PAGE,
      "GET /client_panel/settlements/index": BAD,
    };
    const runtime = fakeRuntime({ now: new Date("2026-10-20T08:00:00Z"), secrets: SECRETS, respond: (input, init) => new Response(answers[`${init?.method ?? "GET"} ${new URL(input).pathname}`] ?? "missing", { headers: { "content-type": "text/html" } }) });
    const storage = createMemoryStorage({ configs: [config], now: () => runtime.now() });
    await runLedgerStep({ runtime, storage, familyId: FAMILY_ID, targets: activityTargets(config).targets, run: newActiveNowRun() });
    return { runtime, storage };
  }

  it("writes the redacted note in a log entry of its own, and the journal error stays short", async () => {
    const { runtime, storage } = await failedStep();
    const line = runtime.logs.find((log) => log.message.startsWith("ledger diagnostics activenow:"));
    expect(line?.level).toBe("warn");
    expect(line?.message).toContain("settlements: status=200 type=text/html length=");
    expect(line?.message).toContain("shape=html:div(p)");
    const check = (await storage.listEvents(FAMILY_ID)).find((event) => event.stream === ledgerCheckStream(NOW_ACCOUNT));
    expect(String(check?.payload.error).length).toBeLessThanOrEqual(200);
    expect(CHILD1).toBeDefined();
    expectRedacted(runtime.logs.map((log) => log.message).join("\n"));
    expectRedacted(JSON.stringify(check?.payload));
  });
});
