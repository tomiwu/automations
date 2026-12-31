import { fakeRuntime, isValidNip, isValidNrb } from "@automations/shared";
import type { Account } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { createEduskyLedgerReader, parseAgreement, snapshotOf } from "./edusky-ledger.ts";
import {
  eduskyForbiddenList,
  eduskyParentAgreement,
  eduskyParentAgreementTwo,
  eduskyParentAuth,
  eduskyParentBalance,
  eduskyParentBalanceTwo,
  eduskyParentList,
} from "./fixtures/edusky-parent-ledger.ts";
import { newOrganizerRun } from "./organizer-run.ts";
import { activityTargets, type ActivityTarget } from "./targets.ts";
import { CHILD1, SECRETS, eduskyAccount, danceActivity, testConfig } from "./test-fixtures.ts";

const ORIGIN = "https://organizer.edusky.example.org";
const API = `${ORIGIN}/core/web/api/`;
const NRB = "61109010140000071219812874";
const NIP = "5261040811";
const SECOND = "00000000-0000-4000-8000-0000000000a9";
const CLOUDFLARE = "<html><title>Just a moment...</title></html>";

it("uses fake numbers with a correct checksum", () => {
  expect(isValidNrb(NRB)).toBe(true);
  expect(isValidNip(NIP)).toBe(true);
});

type Answer = { status?: number; body: string };
const json = (value: unknown, status = 200): Answer => ({ status, body: JSON.stringify(value) });

const AGREEMENT_ONE = {
  id: 90210,
  number: "UM/1/2026",
  child: { name: "Child Two" },
  plan: [
    { dateTo: "2026-10-10", value: 120.5, missingValue: 0 },
    { dateTo: "2026-11-10", value: "120,50 zł", missingValue: 120.5 },
    { dateTo: "2026-12-10", value: 0, missingValue: 0 },
  ],
  transfer: { recipientName: "Example Foundation", nip: NIP, accountNumber: `PL ${NRB.slice(0, 2)} ${NRB.slice(2)}` },
};
const BALANCE_ONE = { due: 241, made: [{ paymentDate: "2026-10-02", transferDate: "2026-10-01", value: 120.5 }], debtValue: 120.5 };
const AGREEMENT_TWO = { id: 90211, number: "UM/2/2026", child: { name: "Child One" }, plan: [{ dateTo: "2026-10-12", value: 80, missingValue: 0 }] };
const BALANCE_TWO = { due: 80, made: [], debtValue: 0 };

const happy = (): Record<string, Answer> => ({
  [`GET ${ORIGIN}/core/web/external/baseconfig`]: json({ OAuth2: { clientId: "cid", accessTokenUri: `${ORIGIN}/core/web/oauth/v2/token` } }),
  [`GET ${ORIGIN}/core/web/oauth/v2/token`]: json({ access_token: "tok" }),
  [`GET ${API}common/users/auth`]: json(eduskyParentAuth),
  [`GET ${API}agreements?page=1&perPage=20`]: json(eduskyForbiddenList, 403),
  [`GET ${API}ext/agreements?page=1&perPage=20`]: json(eduskyParentList),
  [`GET ${API}ext/agreements/90210`]: json(AGREEMENT_ONE),
  [`GET ${API}ext/agreementinvoicesbalance?idAgreement=90210`]: json(BALANCE_ONE),
  [`GET ${API}ext/agreements/90211`]: json(AGREEMENT_TWO),
  [`GET ${API}ext/agreementinvoicesbalance?idAgreement=90211`]: json(BALANCE_TWO),
});

const secondAccount: Account = { ...eduskyAccount, id: SECOND, child_id: CHILD1, group: "Group Red" };

function targets(...extra: Account[]): ActivityTarget[] {
  const config = testConfig();
  config.accounts = [eduskyAccount, ...extra];
  config.activities = [danceActivity, ...extra.map((account) => ({ ...danceActivity, id: `act-${account.id}`, account_id: account.id, child_id: account.child_id }))];
  return activityTargets(config).targets;
}

function setup(answers: Record<string, Answer>) {
  const runtime = fakeRuntime({
    secrets: SECRETS,
    now: new Date("2026-10-20T08:00:00Z"),
    respond: (input, init) => {
      const url = new URL(input);
      const query = /^\?(idAgreement|page)/.test(url.search) ? url.search : "";
      const answer = answers[`${init?.method ?? "GET"} ${url.origin}${url.pathname}${query}`] ?? { status: 404, body: "missing" };
      return new Response(answer.body, { status: answer.status ?? 200 });
    },
  });
  const paths = () => runtime.requests.map((r) => new URL(r.input).pathname.replace("/core/web/", ""));
  return { runtime, paths };
}

describe("parseAgreement", () => {
  it("maps plan rows to charges, made payments to payments, the debt and the transfer", () => {
    const parsed = parseAgreement(AGREEMENT_ONE, BALANCE_ONE);
    expect(parsed.entries).toEqual([
      { date: "2026-10-10", kind: "charge", title: "UM/1/2026", amount: 12050 },
      { date: "2026-11-10", kind: "charge", title: "UM/1/2026", amount: 12050 },
      { date: "2026-10-02", kind: "payment", title: "UM/1/2026", amount: 12050 },
    ]);
    expect(parsed.debt).toBe(12050);
    expect(parsed.transfer).toEqual({ recipientName: "Example Foundation", nip: NIP, account: NRB });
  });

  it("drops a transfer field that is not a valid NRB or NIP", () => {
    const bad = { ...AGREEMENT_ONE, transfer: { recipientName: "Example Foundation", nip: "1234567890", accountNumber: "12345" } };
    expect(parseAgreement(bad, BALANCE_ONE).transfer).toEqual({ recipientName: "Example Foundation", nip: null, account: null });
    expect(parseAgreement({ ...AGREEMENT_ONE, transfer: undefined }, BALANCE_ONE).transfer).toBeNull();
  });

  it("reads the plan, made and debtValue from the balance when the agreement has none", () => {
    const parsed = parseAgreement({ id: 5 }, { plan: [{ dateTo: "2026-10-10", paymentMissingValue: 10 }], paymentsMade: [], balance: { debtValue: 10 } });
    expect(parsed.entries).toEqual([{ date: "2026-10-10", kind: "charge", title: "5", amount: 1000 }]);
    expect(parsed.debt).toBe(1000);
  });

  it("falls back to the transfer date for a payment without a payment date", () => {
    const parsed = parseAgreement({ id: 5, plan: [] }, { made: [{ transferDate: "2026-10-01", value: 5 }], debtValue: 0 });
    expect(parsed.entries.map((entry) => entry.date)).toEqual(["2026-10-01"]);
  });

  // Shape record of 2026-12-31 (key names only): `dateTo` is a serialized date-time object and `value` is a text amount.
  const DATE_OBJECT = { date: "2027-01-10 00:00:00.000000", timezone_type: 3, timezone: "Europe/Warsaw" };

  it("reads a plan row whose dateTo is a date object and whose value is a text amount", () => {
    const parsed = parseAgreement({ id: 5, plan: [{ dateTo: DATE_OBJECT, value: "120,50 zł", missingValue: 0 }] }, { debtValue: 0 });
    expect(parsed.entries).toEqual([{ date: "2027-01-10", kind: "charge", title: "5", amount: 12050 }]);
  });

  it.each(["paymentDate", "transferDate"])("reads a payment row whose %s is a date object", (key) => {
    const parsed = parseAgreement({ id: 5, plan: [] }, { made: [{ [key]: { date: "2027-01-03 10:11:12.000000" }, value: 5 }], debtValue: 0 });
    expect(parsed.entries).toEqual([{ date: "2027-01-03", kind: "payment", title: "5", amount: 500 }]);
  });

  it.each([
    ["an object without a date", { timezone: "Europe/Warsaw" }],
    ["an object with a date that is not a text", { date: 20270110 }],
    ["an object with a date that is not a date text", { date: "tomorrow" }],
    ["an object with a nested object date", { date: { date: "2027-01-10" } }],
    ["an array", ["2027-01-10"]],
  ])("still gives a shape error for a date that is %s", (_name, dateTo) => {
    expect(() => parseAgreement({ id: 5, plan: [{ dateTo, value: "1,00 zł" }] }, { debtValue: 0 })).toThrow(/shape/);
  });

  it.each([
    ["no plan and no debtValue", { id: 5 }, {}],
    ["a plan row without a date", { id: 5, plan: [{ value: 5 }] }, { debtValue: 0 }],
    ["a plan row without an amount", { id: 5, plan: [{ dateTo: "2026-10-10" }] }, { debtValue: 0 }],
    ["a payment with a bad amount", { id: 5, plan: [] }, { made: [{ paymentDate: "2026-10-01", value: "n/a" }], debtValue: 0 }],
    ["a bad debtValue", { id: 5, plan: [] }, { debtValue: "n/a" }],
  ])("throws for %s", (_name, agreement, balance) => {
    expect(() => parseAgreement(agreement, balance)).toThrow(/shape/);
  });
});

describe("display metadata of the snapshot", () => {
  it("maps the courseTitle of each agreement to its entry title (the agreement number)", () => {
    const parsed = parseAgreement(eduskyParentAgreement, eduskyParentBalance);
    expect(parsed.entries.every((entry) => entry.title === "AB12CD34/2026")).toBe(true);
    expect(parsed.courseTitle).toBe("Example Course");
    expect(snapshotOf([parsed]).display).toEqual({ courses: { "AB12CD34/2026": "Example Course" } });
  });

  it("keeps the course of each agreement under its own title", () => {
    const one = parseAgreement(eduskyParentAgreement, eduskyParentBalance);
    const two = parseAgreement({ ...eduskyParentAgreementTwo, courseTitle: "Other Course" }, eduskyParentBalanceTwo);
    expect(snapshotOf([one, two]).display?.courses).toEqual({ "AB12CD34/2026": "Example Course", "EF56GH78/2026": "Other Course" });
  });

  it("saves no display when no response has a course title or an organizer name", () => {
    const { courseTitle: _course, ...bare } = eduskyParentAgreement;
    expect(snapshotOf([parseAgreement(bare, eduskyParentBalance)]).display).toBeUndefined();
    expect(snapshotOf([parseAgreement(AGREEMENT_ONE, BALANCE_ONE)]).display).toBeUndefined();
  });

  it("saves an organizer name only when the agreement response has one", () => {
    const named = { ...eduskyParentAgreement, organizerName: "Example School" };
    expect(snapshotOf([parseAgreement(named, eduskyParentBalance)]).display).toEqual({
      organizerName: "Example School",
      courses: { "AB12CD34/2026": "Example Course" },
    });
  });

  it("saves the display of the matched agreements only, in the same requests", async () => {
    const answers = {
      ...happy(),
      [`GET ${API}ext/agreements/90210`]: json(eduskyParentAgreement),
      [`GET ${API}ext/agreementinvoicesbalance?idAgreement=90210`]: json(eduskyParentBalance),
      [`GET ${API}ext/agreements/90211`]: json({ ...eduskyParentAgreementTwo, courseTitle: "Other Course" }),
      [`GET ${API}ext/agreementinvoicesbalance?idAgreement=90211`]: json(eduskyParentBalanceTwo),
    };
    const { runtime, paths } = setup(answers);
    const all = targets(secondAccount);
    const read = await createEduskyLedgerReader(runtime, all).read(all[1]!);
    expect(read.display).toEqual({ courses: { "EF56GH78/2026": "Other Course" } });
    expect(paths().filter((path) => path.includes("agreement"))).toHaveLength(5);
  });
});

const BAD_ROW = { termin: "2026-12-10", kwota: "99,99 zł", owner: "Example Parent", ref: 4711 };
const badAgreement = (): Record<string, Answer> => ({
  ...happy(),
  [`GET ${API}ext/agreements/90210`]: json({ ...AGREEMENT_ONE, plan: [...AGREEMENT_ONE.plan, BAD_ROW] }),
});

describe("a bad agreement of a login with two agreements", () => {
  it("gives the good Account its snapshot and the bad Account an error", async () => {
    const { runtime } = setup(badAgreement());
    const all = targets(secondAccount);
    const reader = createEduskyLedgerReader(runtime, all);
    const good = await reader.read(all[1]!);
    expect(good.entries.map((entry) => [entry.date, entry.kind, entry.amount])).toEqual([["2026-10-12", "charge", 8000]]);
    await expect(reader.read(all[0]!)).rejects.toMatchObject({ outcome: "error" });
  });

  it("names the part, the row index and the key names, and no value, in the error text", async () => {
    const { runtime } = setup(badAgreement());
    const all = targets(secondAccount);
    const error = (await createEduskyLedgerReader(runtime, all).read(all[0]!).catch((reason: unknown) => reason)) as Error;
    expect(error.message).toBe("Edusky agreement: unexpected shape, plan row 4 of 4 not recognised (keys: kwota, owner, ref, termin)");
  });

  it("makes no extra request for the bad agreement", async () => {
    const { runtime, paths } = setup(badAgreement());
    const all = targets(secondAccount);
    const reader = createEduskyLedgerReader(runtime, all);
    await reader.read(all[1]!).catch(() => undefined);
    await reader.read(all[0]!).catch(() => undefined);
    expect(paths().filter((path) => path.includes("agreement"))).toHaveLength(5);
  });

  it("fails the only Account of a login that takes all agreements, when one agreement is bad", async () => {
    const { runtime } = setup({ ...badAgreement(), [`GET ${API}ext/agreements/90211`]: json({ ...AGREEMENT_TWO, child: { name: "Someone" } }) });
    const all = targets();
    await expect(createEduskyLedgerReader(runtime, all).read(all[0]!)).rejects.toMatchObject({ outcome: "error" });
  });

  it("still fails the whole login for an HTTP failure of one agreement", async () => {
    const { runtime } = setup({ ...happy(), [`GET ${API}ext/agreements/90210`]: { status: 500, body: "x" } });
    const all = targets(secondAccount);
    await expect(createEduskyLedgerReader(runtime, all).read(all[1]!)).rejects.toMatchObject({ outcome: "error" });
  });
});

describe("createEduskyLedgerReader", () => {
  it("reads the agreements of the Account and gives the snapshot", async () => {
    const { runtime, paths } = setup(happy());
    const read = await createEduskyLedgerReader(runtime, targets(secondAccount)).read(targets(secondAccount)[1]!);
    expect(read).toMatchObject({ service: "edusky", banner: { debt: false, debtAmount: null }, transfer: null });
    expect(read.entries.map((entry) => [entry.date, entry.kind, entry.amount])).toEqual([["2026-10-12", "charge", 8000]]);
    expect(paths().filter((path) => path.includes("agreement"))).toHaveLength(5);
  });

  it("gives the debt banner and the transfer of the matched agreement, without data of the other Account", async () => {
    const { runtime } = setup(happy());
    const all = targets(secondAccount);
    const read = await createEduskyLedgerReader(runtime, all).read(all[0]!);
    expect(read.banner).toEqual({ debt: true, debtAmount: 12050 });
    expect(read.transfer).toEqual({ recipientName: "Example Foundation", nip: NIP, account: NRB });
    expect(read.entries).toHaveLength(3);
    expect(JSON.stringify(read)).not.toContain("UM/2/2026");
  });

  it("logs in once and reads the agreements once for two Accounts of one login", async () => {
    const { runtime, paths } = setup(happy());
    const all = targets(secondAccount);
    const reader = createEduskyLedgerReader(runtime, all);
    await reader.read(all[0]!);
    await reader.read(all[1]!);
    expect(paths().filter((path) => path.endsWith("oauth/v2/token"))).toHaveLength(1);
    expect(paths().filter((path) => path === "api/ext/agreements")).toHaveLength(1);
    expect(paths().filter((path) => path.includes("users/auth"))).toEqual([]);
    expect(paths().filter((path) => path.includes("ext/agreements/"))).toHaveLength(2);
  });

  it("uses all agreements for the only Account of a login, also when no text names its group or Child", async () => {
    const answers = {
      ...happy(),
      [`GET ${API}ext/agreements/90210`]: json({ ...AGREEMENT_ONE, child: { name: "Someone" } }),
      [`GET ${API}ext/agreements/90211`]: json({ ...AGREEMENT_TWO, child: { name: "Someone" } }),
    };
    const { runtime } = setup(answers);
    const all = targets();
    expect((await createEduskyLedgerReader(runtime, all).read(all[0]!)).entries).toHaveLength(4);
  });

  it("gives each Account the agreements that name its group before the agreements that name only its Child", async () => {
    const answers = {
      ...happy(),
      [`GET ${API}ext/agreements/90210`]: json({ ...AGREEMENT_ONE, group: "Group Blue" }),
      [`GET ${API}ext/agreements/90211`]: json({ ...AGREEMENT_TWO, child: { name: "Child Two" }, group: "Group Green" }),
    };
    const { runtime } = setup(answers);
    const all = targets({ ...secondAccount, child_id: eduskyAccount.child_id, group: "Group Green" });
    const reader = createEduskyLedgerReader(runtime, all);
    expect((await reader.read(all[0]!)).entries.map((entry) => entry.title)).toEqual(["UM/1/2026", "UM/1/2026", "UM/1/2026"]);
    expect((await reader.read(all[1]!)).entries.map((entry) => entry.title)).toEqual(["UM/2/2026"]);
  });

  it("gives an error, not an empty snapshot, when no agreement matches one of several Accounts", async () => {
    const { runtime } = setup({ ...happy(), [`GET ${API}ext/agreements/90211`]: json({ ...AGREEMENT_TWO, child: { name: "Someone" } }) });
    const all = targets({ ...secondAccount, group: "Group Green" });
    await expect(createEduskyLedgerReader(runtime, all).read(all[1]!)).rejects.toMatchObject({ outcome: "error" });
  });

  it("reuses the access token of the Sessions step", async () => {
    const { runtime, paths } = setup(happy());
    const run = newOrganizerRun();
    run.edusky.set(`${ORIGIN}|CHILD2_EDUSKY_LOGIN`, "tok");
    const all = targets();
    await createEduskyLedgerReader(runtime, all, run).read(all[0]!);
    expect(paths().filter((path) => path.includes("oauth") || path.includes("baseconfig"))).toEqual([]);
    expect(new Headers(runtime.requests[0]?.init?.headers).get("authorization")).toBe("Bearer tok");
  });

  it("stores the token of its own login for the next reader", async () => {
    const { runtime } = setup(happy());
    const run = newOrganizerRun();
    const all = targets();
    await createEduskyLedgerReader(runtime, all, run).read(all[0]!);
    expect(run.edusky.get(`${ORIGIN}|CHILD2_EDUSKY_LOGIN`)).toBe("tok");
  });

  it("gives block for the Cloudflare challenge on the login and on an agreement", async () => {
    const login = setup({ ...happy(), [`GET ${ORIGIN}/core/web/oauth/v2/token`]: { status: 403, body: CLOUDFLARE } });
    const all = targets();
    await expect(createEduskyLedgerReader(login.runtime, all).read(all[0]!)).rejects.toMatchObject({ outcome: "block" });
    const page = setup({ ...happy(), [`GET ${API}ext/agreements/90210`]: { status: 403, body: CLOUDFLARE } });
    await expect(createEduskyLedgerReader(page.runtime, all).read(all[0]!)).rejects.toMatchObject({ outcome: "block" });
  });

  it("gives login_redirect for a rejected login and for HTTP 401 on the data", async () => {
    const rejected = setup({ ...happy(), [`GET ${ORIGIN}/core/web/oauth/v2/token`]: json({ error: "invalid_grant" }, 400) });
    const all = targets();
    await expect(createEduskyLedgerReader(rejected.runtime, all).read(all[0]!)).rejects.toMatchObject({ outcome: "login_redirect" });
    const expired = setup({ ...happy(), [`GET ${API}ext/agreements?page=1&perPage=20`]: { status: 401, body: "" } });
    await expect(createEduskyLedgerReader(expired.runtime, all).read(all[0]!)).rejects.toMatchObject({ outcome: "login_redirect" });
  });

  it("gives error for malformed JSON, an empty agreement list, a missing agreement and an unknown shape", async () => {
    const all = targets();
    const cases: Record<string, Answer>[] = [
      { [`GET ${API}ext/agreements/90210`]: { body: "<html>" } },
      { [`GET ${API}ext/agreements?page=1&perPage=20`]: json({ data: [] }) },
      { [`GET ${API}ext/agreements?page=1&perPage=20`]: json({ other: [{ id: 90210 }] }) },
      { [`GET ${API}ext/agreements?page=1&perPage=20`]: json({ data: [{ id: 90210 }, { name: "no id" }] }) },
      { [`GET ${API}ext/agreements?page=1&perPage=20`]: json(eduskyForbiddenList, 403) },
      { [`GET ${API}ext/agreements/90210`]: { status: 500, body: "x" } },
      { [`GET ${API}ext/agreementinvoicesbalance?idAgreement=90210`]: json({ other: 1 }), [`GET ${API}ext/agreements/90210`]: json({ id: 90210 }) },
    ];
    for (const extra of cases) {
      const { runtime } = setup({ ...happy(), ...extra });
      await expect(createEduskyLedgerReader(runtime, all).read(all[0]!)).rejects.toMatchObject({ outcome: "error" });
    }
  });

  it.each([[[{ id: 90210 }]], [{ items: [{ id: 90210 }] }], [{ rows: [{ id: 90210 }] }], [{ data: [{ id: 90210 }] }]])(
    "reads the list of ext/agreements in the shape %j, without users/auth and without the old list",
    async (list) => {
      const { runtime, paths } = setup({ ...happy(), [`GET ${API}ext/agreements?page=1&perPage=20`]: json(list) });
      const all = targets();
      expect((await createEduskyLedgerReader(runtime, all).read(all[0]!)).entries).toHaveLength(3);
      expect(paths().filter((path) => path.includes("users/auth") || path.endsWith("api/agreements"))).toEqual([]);
    },
  );

  it("gives the same failure to the second Account of a login without a new request", async () => {
    const { runtime, paths } = setup({ ...happy(), [`GET ${API}ext/agreements/90210`]: { body: "<html>" } });
    const all = targets(secondAccount);
    const reader = createEduskyLedgerReader(runtime, all);
    await expect(reader.read(all[0]!)).rejects.toMatchObject({ outcome: "error" });
    const before = paths().length;
    await expect(reader.read(all[1]!)).rejects.toMatchObject({ outcome: "error" });
    expect(paths()).toHaveLength(before);
  });

  it("holds no value of the family in an error text", async () => {
    const { runtime } = setup({ ...happy(), [`GET ${API}ext/agreements/90210`]: json({ id: 90210, plan: [{ dateTo: "2026-10-10", value: "Example Foundation" }] }) });
    const all = targets();
    const error = (await createEduskyLedgerReader(runtime, all).read(all[0]!).catch((reason: unknown) => reason)) as Error;
    expect(error.message).not.toMatch(/Example Foundation|90210|login-two|password/);
  });
});
