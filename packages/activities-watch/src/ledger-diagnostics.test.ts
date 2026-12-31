import { writeFileSync } from "node:fs";
import { createMemoryStorage, ledgerCheckStream, ledgerStream } from "@automations/librus-data";
import { fakeRuntime, type Account, type Config } from "@automations/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { newActiveNowRun } from "./activenow-source.ts";
import { eduskyParentAuth } from "./fixtures/edusky-parent-ledger.ts";
import { parseAgreement } from "./edusky-agreement.ts";
import { DIAGNOSTICS_KEY, DIAGNOSTICS_MAX, ledgerDiagnosticsExport, loadShapes, saveShape, type DiagnosticsStore, type StoredShape } from "./ledger-diagnostics.ts";
import { keyClasses, shapeRecord, valueClass, ShapeFailure } from "./ledger-shape.ts";
import { runLedgerStep } from "./ledger-step.ts";
import { activityTargets } from "./targets.ts";
import { CHILD1, FAMILY_ID, SECRETS, danceActivity, eduskyAccount, testConfig } from "./test-fixtures.ts";

const ORIGIN = "https://organizer.edusky.example.org";
const API = `${ORIGIN}/core/web/api/`;
const NOW = new Date("2026-10-20T08:00:00Z");
const SECOND = "00000000-0000-4000-8000-0000000000a9";

// Invented values. None of them may reach the stored diagnostics.
const SECRET_VALUES = ["2026-12-10", "99,99 zł", "Example Parent", "4711", "UM/1/2026", "Child Two", "88123", "Example Foundation", "Secret Plan Label"];
const BAD_ROW = { termin: "2026-12-10", kwota: "99,99 zł", owner: "Example Parent", ref: 4711, label: "Secret Plan Label", nothing: null, flag: true, tags: [1], inner: { a: 1 }, blank: " " };

const AGREEMENT_BAD = {
  id: 88123,
  number: "UM/1/2026",
  child: { name: "Child Two" },
  plan: [{ dateTo: "2026-10-10", value: 120.5 }, BAD_ROW],
  transfer: { recipientName: "Example Foundation" },
};
const AGREEMENT_GOOD = { id: 90211, number: "UM/2/2026", child: { name: "Child One" }, plan: [{ dateTo: "2026-10-12", value: 80 }] };

type Answers = Record<string, { status?: number; body: string }>;
const json = (value: unknown) => ({ body: JSON.stringify(value) });

const answers = (): Answers => ({
  [`GET ${ORIGIN}/core/web/external/baseconfig`]: json({ OAuth2: { clientId: "cid", accessTokenUri: `${ORIGIN}/core/web/oauth/v2/token` } }),
  [`GET ${ORIGIN}/core/web/oauth/v2/token`]: json({ access_token: "tok" }),
  [`GET ${API}common/users/auth`]: json(eduskyParentAuth),
  [`GET ${API}ext/agreements`]: json({ data: [{ id: 88123 }, { id: 90211 }] }),
  [`GET ${API}ext/agreements/88123`]: json(AGREEMENT_BAD),
  [`GET ${API}ext/agreementinvoicesbalance`]: json({ debtValue: 0, made: [] }),
  [`GET ${API}ext/agreements/90211`]: json(AGREEMENT_GOOD),
});

const secondAccount: Account = { ...eduskyAccount, id: SECOND, child_id: CHILD1, group: "Group Red" };

function configOf(): Config {
  const base = testConfig();
  const accounts = [eduskyAccount, secondAccount];
  return { ...base, accounts, activities: accounts.map((account, index) => ({ ...danceActivity, id: `act-${index}`, account_id: account.id, child_id: account.child_id })) };
}

function memoryStore(initial?: string): DiagnosticsStore & { map: Map<string, string> } {
  const map = new Map<string, string>(initial === undefined ? [] : [[DIAGNOSTICS_KEY, initial]]);
  return { map, get: async (key) => map.get(key), set: async (key, value) => void map.set(key, value) };
}

function setup(body: Answers = answers()) {
  const runtime = fakeRuntime({
    now: NOW,
    secrets: SECRETS,
    respond: (input, init) => {
      const url = new URL(input);
      const answer = body[`${init?.method ?? "GET"} ${url.origin}${url.pathname}`] ?? { status: 404, body: "missing" };
      return new Response(answer.body, { status: answer.status ?? 200 });
    },
  });
  const config = configOf();
  const storage = createMemoryStorage({ configs: [config], now: () => NOW });
  const diagnostics = memoryStore();
  const targets = activityTargets(config).targets;
  const step = () => runLedgerStep({ runtime, storage, familyId: FAMILY_ID, targets, run: newActiveNowRun(), diagnostics });
  const events = async (stream: string) => (await storage.listEvents(FAMILY_ID)).filter((event) => event.stream === stream);
  return { runtime, storage, diagnostics, step, events };
}

afterEach(() => vi.unstubAllGlobals());

describe("the ledger step with one bad agreement in a login", () => {
  it("saves the snapshot of the good Account, fails the bad Account and saves no empty snapshot", async () => {
    const { step, events } = setup();
    const summary = await step();
    expect(summary).toMatchObject({ read: 1, failed: 1, partialFailures: [{ part: "ledger", service: "edusky", outcome: "error" }] });
    const good = await events(ledgerStream(SECOND));
    expect(good).toHaveLength(1);
    expect(good[0]!.payload).toMatchObject({ banner: { debt: false } });
    expect(await events(ledgerStream(eduskyAccount.id))).toEqual([]);
    expect((await events(ledgerCheckStream(eduskyAccount.id)))[0]!.payload).toMatchObject({ outcome: "error" });
  });

  it("logs the part, the row index and the key names, and no value", async () => {
    const { step, runtime } = setup();
    await step();
    const line = runtime.logs.map((log) => log.message).find((message) => message.startsWith("ledger: read failed"))!;
    expect(line).toContain("unexpected shape, plan row 2 of 2 not recognised (keys: blank, flag, inner, kwota, label, nothing, owner, ref, tags, termin)");
    for (const value of SECRET_VALUES) expect(line).not.toContain(value);
  });

  it("stores one shape record with the time and the Account ID, and no value", async () => {
    const { step, diagnostics } = setup();
    await step();
    const stored = diagnostics.map.get(DIAGNOSTICS_KEY)!;
    const records = JSON.parse(stored) as StoredShape[];
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ at: NOW.toISOString(), accountId: eduskyAccount.id });
    expect(records[0]!.shape).toEqual({
      service: "edusky",
      part: "plan row",
      rowIndex: 2,
      rowCount: 2,
      rowClass: "object",
      keys: {
        blank: "string:empty", flag: "boolean", inner: "object", kwota: "string:amount", label: "string:text",
        nothing: "null", owner: "string:text", ref: "number", tags: "array", termin: "string:date",
      },
      nested: { inner: { a: "number" } },
      documents: {
        agreement: { child: "object", id: "number", number: "string:text", plan: "array", transfer: "object" },
        balance: { debtValue: "number", made: "array" },
      },
    });
    for (const value of SECRET_VALUES) expect(stored).not.toContain(value);
  });

  it("records the nested key names and classes of an object field, and no value", async () => {
    const row = { dateTo: { date: "2027-02-11 00:00:00.000000", timezone: "Europe/Example", deep: { x: 1 } }, value: "Example Amount 77", plain: "Secret Plan Label" };
    const bad = { ...AGREEMENT_BAD, plan: [row] };
    const { step, diagnostics } = setup({ ...answers(), [`GET ${API}ext/agreements/88123`]: json(bad) });
    await step();
    const stored = diagnostics.map.get(DIAGNOSTICS_KEY)!;
    const shape = (JSON.parse(stored) as StoredShape[])[0]!.shape;
    expect(shape.keys).toEqual({ dateTo: "object", plain: "string:text", value: "string:text" });
    expect(shape.nested).toEqual({ dateTo: { date: "string:date", deep: "object", timezone: "string:text" } });
    for (const value of ["2027-02-11", "Europe/Example", "Example Amount 77", "Secret Plan Label"]) expect(stored).not.toContain(value);
  });

  it("records nothing when no Account fails, and nothing without a store", async () => {
    const good = setup({ ...answers(), [`GET ${API}ext/agreements`]: json({ data: [{ id: 90211 }] }) });
    await good.step();
    expect(good.diagnostics.map.size).toBe(0);
    const { runtime, storage } = setup();
    const targets = activityTargets(configOf()).targets;
    await expect(runLedgerStep({ runtime, storage, familyId: FAMILY_ID, targets, run: newActiveNowRun() })).resolves.toMatchObject({ read: 1, failed: 1 });
  });

  it("logs a fault of the diagnostics storage and still saves the failed outcome", async () => {
    const { storage, runtime } = setup();
    const broken: DiagnosticsStore = { get: async () => undefined, set: async () => Promise.reject(new Error("storage down")) };
    const targets = activityTargets(configOf()).targets;
    await runLedgerStep({ runtime, storage, familyId: FAMILY_ID, targets, run: newActiveNowRun(), diagnostics: broken });
    expect(runtime.logs.map((log) => log.message)).toContain("ledger: could not save the shape diagnostics");
    expect((await storage.listEvents(FAMILY_ID)).some((event) => event.stream === ledgerCheckStream(eduskyAccount.id))).toBe(true);
  });
});

describe("value classes and shape records", () => {
  it("has no nested field when the row has no object value, and limits the inner keys", () => {
    expect(shapeRecord({ agreement: {}, balance: {} }, { part: "plan row", row: { a: 1 }, index: 1, count: 1 })).not.toHaveProperty("nested");
    const wide = Object.fromEntries(Array.from({ length: 100 }, (_, n) => [`k${String(n).padStart(3, "0")}${"x".repeat(60)}`, 1]));
    const record = shapeRecord({ agreement: {}, balance: {} }, { part: "plan row", row: { big: wide, list: [1], nothing: null }, index: 1, count: 1 });
    expect(Object.keys(record.nested ?? {})).toEqual(["big"]);
    const inner = Object.keys(record.nested!.big!);
    expect(inner).toHaveLength(60);
    expect(inner.every((name) => name.length <= 40)).toBe(true);
  });

  it.each([
    [null, "null"], [undefined, "null"], [true, "boolean"], [5, "number"], [[], "array"], [{}, "object"],
    ["2026-01-02T10:00:00", "string:date"], ["120,50 zł", "string:amount"], ["12", "string:amount"], ["", "string:empty"], ["  ", "string:empty"], ["Example", "string:text"],
  ])("classifies %j as %s", (value, expected) => {
    expect(valueClass(value)).toBe(expected);
  });

  it("sorts the keys and gives null for a value that is not an object", () => {
    expect(Object.keys(keyClasses({ b: 1, a: 2 })!)).toEqual(["a", "b"]);
    expect(keyClasses("text")).toBeNull();
  });

  it("describes a row that is not an object, and a part that is not a row", () => {
    const row = shapeRecord({ agreement: {}, balance: "text" }, { part: "payment row", row: "Example", index: 1, count: 3 });
    expect(row).toMatchObject({ rowClass: "string:text", keys: {}, rowIndex: 1, rowCount: 3, documents: { agreement: {}, balance: null } });
    expect(shapeRecord({ agreement: {}, balance: {} }, { part: "debt" })).toMatchObject({ rowIndex: null, rowCount: null, rowClass: null, keys: {} });
  });

  it("gives a shape failure with the part and the keys of the documents for plan and debt", () => {
    const error = (() => {
      try {
        parseAgreement({ id: 5, extra: "x" }, { other: 1 });
      } catch (reason) {
        return reason;
      }
    })();
    expect(error).toBeInstanceOf(ShapeFailure);
    expect((error as ShapeFailure).message).toBe("Edusky agreement: unexpected shape, plan and debt not recognised (keys: extra, id, other)");
    expect((error as ShapeFailure).shape.part).toBe("plan and debt");
  });

  it("gives a shape failure for a debt that is not an amount and for a payment row", () => {
    expect(() => parseAgreement({ id: 5, plan: [] }, { debtValue: "n/a" })).toThrow(/unexpected shape, debt not recognised/);
    expect(() => parseAgreement({ id: 5, plan: [] }, { made: [{ value: 1 }], debtValue: 0 })).toThrow(/payment row 1 of 1 not recognised \(keys: value\)/);
  });
});

describe("the stored records", () => {
  const record = (n: number): StoredShape => ({ at: `2026-10-${String(n).padStart(2, "0")}T08:00:00.000Z`, accountId: `a${n}`, shape: shapeRecord({ agreement: {}, balance: {} }, { part: "debt" }) });

  it("keeps the last 10 records", async () => {
    const store = memoryStore();
    for (let n = 1; n <= 12; n += 1) await saveShape(store, record(n));
    const kept = await loadShapes(store);
    expect(kept).toHaveLength(DIAGNOSTICS_MAX);
    expect(kept.map((item) => item.accountId)).toEqual(Array.from({ length: 10 }, (_, n) => `a${n + 3}`));
  });

  it("treats a damaged or empty value as no records", async () => {
    expect(await loadShapes(memoryStore("{not json"))).toEqual([]);
    expect(await loadShapes(memoryStore(""))).toEqual([]);
    expect(await loadShapes(memoryStore('{"a":1}'))).toEqual([]);
  });
});

describe("./ledger-diagnostics", () => {
  it("returns the stored records, the newest first, and makes no fetch", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const store = memoryStore();
    await saveShape(store, { at: "2026-10-19T08:00:00.000Z", accountId: "a1", shape: shapeRecord({ agreement: {}, balance: {} }, { part: "debt" }) });
    await saveShape(store, { at: "2026-10-20T08:00:00.000Z", accountId: "a2", shape: shapeRecord({ agreement: {}, balance: {} }, { part: "debt" }) });
    const result = await ledgerDiagnosticsExport({ store });
    expect(result.records.map((item) => item.accountId)).toEqual(["a2", "a1"]);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns no record for an empty storage", async () => {
    expect(await ledgerDiagnosticsExport({ store: memoryStore() }, {})).toEqual({ records: [] });
  });

  it.each([[{ day: "2026-10-20" }], [{ accountId: "a1" }], [[]], ["text"], [null]])("rejects the input %j", async (input) => {
    await expect(ledgerDiagnosticsExport({ store: memoryStore() }, input)).rejects.toThrow();
  });
});

describe.runIf(process.env.EDUSKY_DIAG_DEMO === "1")("demo", () => {
  it("writes the stored diagnostics of the fixture to /tmp/edusky-diagnostics-demo.json", async () => {
    const { step, diagnostics } = setup();
    await step();
    writeFileSync("/tmp/edusky-diagnostics-demo.json", `${JSON.stringify(await ledgerDiagnosticsExport({ store: diagnostics }), null, 2)}\n`);
  });
});
