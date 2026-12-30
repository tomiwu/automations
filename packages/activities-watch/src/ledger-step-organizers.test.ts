import { createMemoryStorage, ledgerCheckStream, ledgerStream } from "@automations/librus-data";
import { createFetchBudget, fakeRuntime, LEDGER_KEY, type Account, type Config } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { newActiveNowRun } from "./activenow-source.ts";
import { eduskyForbiddenList, eduskyParentAuth } from "./fixtures/edusky-parent-ledger.ts";
import { runLedgerStep } from "./ledger-step.ts";
import { runActivitiesWatch } from "./run.ts";
import { activityTargets } from "./targets.ts";
import { CHILD1, EDUSKY_ACCOUNT, FAMILY_ID, SECRETS, activeNowAccount, choirActivity, danceActivity, eduskyAccount, testConfig } from "./test-fixtures.ts";

const EDUSKY = "https://organizer.edusky.example.org";
const OTHER_EDUSKY = "https://other.edusky.example.org";
const MONDO = "https://mondo.example.org";
const MONDO_ACCOUNT = "00000000-0000-4000-8000-0000000000a3";
const MONDO_TWO = "00000000-0000-4000-8000-0000000000a4";
const EDUSKY_TWO = "00000000-0000-4000-8000-0000000000a5";
const NOW = new Date("2026-10-20T08:00:00Z");
const NRB = "61109010140000071219812874";
const NIP = "5261040811";
const CLOUDFLARE = "<html><title>Just a moment...</title></html>";

type Answers = Record<string, { status?: number; body: string }>;
const json = (value: unknown, status = 200) => ({ status, body: JSON.stringify(value) });
const picker = `<button><img src="/parent/photo-children/h-one"><span>Child One</span></button>`;

const eduskyAnswers = (origin: string): Answers => ({
  [`GET ${origin}/core/web/external/baseconfig`]: json({ OAuth2: { clientId: "cid", accessTokenUri: `${origin}/core/web/oauth/v2/token` } }),
  [`GET ${origin}/core/web/oauth/v2/token`]: json({ access_token: "tok" }),
  [`GET ${origin}/core/web/api/common/users/auth`]: json(eduskyParentAuth),
  [`GET ${origin}/core/web/api/agreements`]: json(eduskyForbiddenList, 403),
  [`GET ${origin}/core/web/api/ext/agreements`]: json({ data: [{ id: 1 }] }),
  [`GET ${origin}/core/web/api/ext/agreements/1`]: json({
    id: 1,
    number: "UM/1/2026",
    plan: [{ dateTo: "2026-10-10", value: 100 }],
    transfer: { recipientName: "Example Foundation", nip: NIP, account: NRB },
  }),
  [`GET ${origin}/core/web/api/ext/agreementinvoicesbalance`]: json({ debtValue: 100, made: [] }),
});

const happy = (): Answers => ({
  ...eduskyAnswers(EDUSKY),
  ...eduskyAnswers(OTHER_EDUSKY),
  [`POST ${MONDO}/login`]: { body: picker },
  [`GET ${MONDO}/parent/xhr-saldo/h-one`]: { body: "<strong>-150,00 zł</strong>" },
  [`GET ${MONDO}/parent/xhr-activity/h-one`]: { body: "<p>no list</p>" },
});

const mondoAccount: Account = { ...activeNowAccount, id: MONDO_ACCOUNT, service: "mondo", origin: MONDO, group: "Child One", login_secret: "CHILD1_MONDO_LOGIN", password_secret: "CHILD1_MONDO_PASSWORD" };
const mondoTwo: Account = { ...mondoAccount, id: MONDO_TWO, login_secret: "CHILD2_MONDO_LOGIN", password_secret: "CHILD2_MONDO_PASSWORD" };
const eduskyTwo: Account = { ...eduskyAccount, id: EDUSKY_TWO, origin: OTHER_EDUSKY, login_secret: "CHILD2_OTHER_LOGIN" };

function configOf(...accounts: Account[]): Config {
  const base = testConfig();
  return {
    ...base,
    accounts,
    activities: accounts.map((account, index) => ({ ...(account.service === "mondo" ? choirActivity : danceActivity), id: `act-${index}`, account_id: account.id, child_id: account.child_id })),
  };
}

function setup(answers: Answers, config: Config) {
  const paths: string[] = [];
  const runtime = fakeRuntime({
    now: NOW,
    secrets: { ...SECRETS, CHILD1_MONDO_LOGIN: "mondo-one", CHILD1_MONDO_PASSWORD: "mondo pass", CHILD2_MONDO_LOGIN: "mondo-two", CHILD2_MONDO_PASSWORD: "mondo pass two", CHILD2_OTHER_LOGIN: "other-login" },
    respond: (input, init) => {
      const url = new URL(input);
      const key = `${init?.method ?? "GET"} ${url.origin}${url.pathname}`;
      paths.push(key);
      const answer = answers[key] ?? { status: 404, body: "missing" };
      return new Response(answer.body, { status: answer.status ?? 200 });
    },
  });
  const storage = createMemoryStorage({ configs: [config], now: () => NOW });
  const targets = activityTargets(config).targets;
  const step = (extra: Partial<Parameters<typeof runLedgerStep>[0]> = {}) =>
    runLedgerStep({ runtime, storage, familyId: FAMILY_ID, targets, run: newActiveNowRun(), ...extra });
  const events = async (stream: string) => (await storage.listEvents(FAMILY_ID)).filter((event) => event.stream === stream);
  const count = (needle: string) => paths.filter((entry) => entry.includes(needle)).length;
  return { runtime, storage, step, paths, events, count };
}

const seedCheck = async (storage: ReturnType<typeof setup>["storage"], accountId: string, hoursAgo: number, outcome: string) =>
  storage.appendEvents([{
    familyId: FAMILY_ID, childId: "c", stream: ledgerCheckStream(accountId), seq: 1, kind: "check", day: null, eventType: "LedgerChecked",
    payload: { readAt: new Date(NOW.getTime() - hoursAgo * 3_600_000).toISOString(), outcome, entries: 0 }, contentHash: "h", source: "activities-watch",
  }]);

describe("the ledger step with Edusky and Mondo", () => {
  it("saves the snapshot and an ok check for each Account, with the saved content", async () => {
    const { step, events } = setup(happy(), configOf(eduskyAccount, mondoAccount));
    expect(await step()).toEqual({ accounts: 2, due: 2, read: 2, changed: 2, failed: 0, partialFailures: [] });
    const edusky = (await events(ledgerStream(EDUSKY_ACCOUNT)))[0]!;
    expect(edusky.payload).toMatchObject({ service: "edusky", banner: { debt: true, debtAmount: 10000 }, transfer: { recipientName: "Example Foundation", nip: NIP, account: NRB } });
    const mondo = (await events(ledgerStream(MONDO_ACCOUNT)))[0]!;
    expect(mondo.payload).toMatchObject({ service: "mondo", entries: [], balance: -15000, transfer: null });
    expect((await events(ledgerCheckStream(MONDO_ACCOUNT)))[0]?.payload).toMatchObject({ outcome: "ok", entries: 0 });
    expect((await events(ledgerCheckStream(EDUSKY_ACCOUNT)))[0]?.payload).toMatchObject({ outcome: "ok", entries: 1 });
  });

  it.each(["ok", "error"])("sends no request when the check heads with outcome %s are 2 hours old", async (outcome) => {
    const { step, storage, paths } = setup(happy(), configOf(eduskyAccount, mondoAccount));
    await seedCheck(storage, EDUSKY_ACCOUNT, 2, outcome);
    await seedCheck(storage, MONDO_ACCOUNT, 2, outcome);
    expect(await step()).toEqual({ accounts: 2, due: 0, read: 0, changed: 0, failed: 0, partialFailures: [] });
    expect(paths).toEqual([]);
  });

  it("reads again after 21 hours and not before", async () => {
    const { step, runtime, count } = setup(happy(), configOf(eduskyAccount, mondoAccount));
    await step();
    runtime.setNow(new Date(NOW.getTime() + 10 * 3_600_000));
    expect((await step()).due).toBe(0);
    runtime.setNow(new Date(NOW.getTime() + 21 * 3_600_000));
    expect(await step()).toMatchObject({ due: 2, read: 2, changed: 0 });
    expect(count("/parent/xhr-saldo/")).toBe(2);
  });

  it("stops the later Edusky Accounts after a Cloudflare block and still reads Mondo", async () => {
    const answers = { ...happy(), [`GET ${EDUSKY}/core/web/oauth/v2/token`]: { status: 403, body: CLOUDFLARE } };
    const { step, events, count } = setup(answers, configOf(eduskyAccount, eduskyTwo, mondoAccount));
    expect(await step()).toMatchObject({ due: 3, read: 1, failed: 1 });
    expect((await events(ledgerCheckStream(EDUSKY_ACCOUNT)))[0]?.payload).toMatchObject({ outcome: "block", entries: 0 });
    expect(await events(ledgerCheckStream(EDUSKY_TWO))).toEqual([]);
    expect(count(`${OTHER_EDUSKY}`)).toBe(0);
    expect(await events(ledgerStream(EDUSKY_ACCOUNT))).toEqual([]);
    expect((await events(ledgerCheckStream(MONDO_ACCOUNT)))[0]?.payload.outcome).toBe("ok");
  });

  it("stops the later Mondo Accounts after HTTP 403", async () => {
    const answers = { ...happy(), [`GET ${MONDO}/parent/xhr-saldo/h-one`]: { status: 403, body: "no" } };
    const { step, events, count } = setup(answers, configOf(mondoAccount, mondoTwo));
    expect(await step()).toMatchObject({ due: 2, read: 0, failed: 1 });
    expect((await events(ledgerCheckStream(MONDO_ACCOUNT)))[0]?.payload).toMatchObject({ outcome: "block" });
    expect(await events(ledgerCheckStream(MONDO_TWO))).toEqual([]);
    expect(count("/login")).toBe(1);
    expect(await events(ledgerStream(MONDO_ACCOUNT))).toEqual([]);
  });

  it("saves outcome login_redirect for a rejected Mondo login and never a balance of 0", async () => {
    const answers = { ...happy(), [`POST ${MONDO}/login`]: { body: '<input name="login[password]">' } };
    const { step, events } = setup(answers, configOf(mondoAccount));
    expect(await step()).toMatchObject({ read: 0, failed: 1 });
    expect((await events(ledgerCheckStream(MONDO_ACCOUNT)))[0]?.payload).toMatchObject({ outcome: "login_redirect", entries: 0 });
    expect(await events(ledgerStream(MONDO_ACCOUNT))).toEqual([]);
  });

  it("saves outcome error for malformed Edusky JSON and writes no snapshot", async () => {
    const answers = { ...happy(), [`GET ${EDUSKY}/core/web/api/ext/agreements/1`]: { body: "<html>" } };
    const { step, events, runtime } = setup(answers, configOf(eduskyAccount));
    expect(await step()).toMatchObject({ read: 0, failed: 1 });
    expect((await events(ledgerCheckStream(EDUSKY_ACCOUNT)))[0]?.payload).toMatchObject({ outcome: "error", entries: 0 });
    expect(await events(ledgerStream(EDUSKY_ACCOUNT))).toEqual([]);
    expect(runtime.logs.some((log) => log.message.startsWith("ledger: read failed: Edusky agreement"))).toBe(true);
  });

  it("does not read below the fetch reserve and names the services", async () => {
    const { step, paths, runtime } = setup(happy(), configOf(eduskyAccount, mondoAccount));
    const data = new Map<string, unknown>([[LEDGER_KEY, JSON.stringify({ week: "2026-10-19", used: 2450 })]]);
    const budget = createFetchBudget({ store: { get: async (key) => data.get(key), set: async (key, value) => void data.set(key, value) }, now: () => NOW });
    expect(await step({ budget })).toMatchObject({ due: 2, read: 0 });
    expect(paths).toEqual([]);
    expect(runtime.logs.map((log) => log.message)).toContain("budget reserve: skipped edusky ledger, mondo ledger");
  });

  it("reuses the Mondo session and the Edusky token of the Sessions step: no second login", async () => {
    const { runtime, storage, count } = setup(happy(), configOf(eduskyAccount, mondoAccount));
    const messenger = { send: async () => undefined };
    const failures = await runActivitiesWatch({ runtime, storage, messenger, familyId: FAMILY_ID });
    expect(failures.filter((failure) => failure.includes("ledger"))).toEqual([]);
    expect(count(`POST ${MONDO}/login`)).toBe(1);
    expect(count("/oauth/v2/token")).toBe(1);
    expect(count("/parent/xhr-saldo/")).toBe(1);
    expect(count("ext/agreements/1")).toBe(1);
  });

  it("logs counts only: no name, amount, NRB, NIP or agreement number", async () => {
    const { step, runtime } = setup(happy(), configOf(eduskyAccount, mondoAccount));
    await step();
    const text = runtime.logs.map((log) => log.message).join("\n");
    expect(text).toContain("ledger: accounts=2 due=2 read=2 changed=2 failed=0");
    for (const value of ["Example Foundation", NRB, NIP, "UM/1/2026", "150", "100", "mondo-one", "login-two"]) expect(text).not.toContain(value);
  });

  it("gives each Account of a shared Edusky login only its agreements", async () => {
    const answers: Answers = {
      ...happy(),
      [`GET ${EDUSKY}/core/web/api/ext/agreements`]: json({ data: [{ id: 1 }, { id: 2 }] }),
      [`GET ${EDUSKY}/core/web/api/ext/agreements/1`]: json({ id: 1, child: "Child Two", plan: [{ dateTo: "2026-10-10", value: 100 }] }),
      [`GET ${EDUSKY}/core/web/api/ext/agreements/2`]: json({ id: 2, child: "Child One", plan: [{ dateTo: "2026-10-11", value: 50 }] }),
    };
    const second: Account = { ...eduskyAccount, id: EDUSKY_TWO, child_id: CHILD1, group: "Group Red" };
    const config = configOf(eduskyAccount, second);
    const { step, events, count } = setup(answers, config);
    await step();
    const amounts = async (id: string) => ((await events(ledgerStream(id)))[0]!.payload.entries as { amount: number }[]).map((entry) => entry.amount);
    expect(await amounts(EDUSKY_ACCOUNT)).toEqual([10000]);
    expect(await amounts(EDUSKY_TWO)).toEqual([5000]);
    expect(count("/oauth/v2/token")).toBe(1);
  });
});
