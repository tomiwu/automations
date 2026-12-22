import { createMemoryStorage, ledgerCheckStream, ledgerStream } from "@automations/librus-data";
import type { LedgerSnapshot } from "@automations/librus-data";
import { describe, expect, it } from "vitest";
import { appendLedger, appendLedgerFailure } from "./ledger-journal.ts";
import { FAMILY_ID, NOW_ACCOUNT, testConfig } from "./test-fixtures.ts";

const NOW = new Date("2026-10-20T08:00:00Z");
const account = testConfig().accounts.find((item) => item.id === NOW_ACCOUNT)!;

const snapshot = (amount = 12000): LedgerSnapshot => ({
  service: "activenow",
  accountId: NOW_ACCOUNT,
  banner: { debt: false, debtAmount: null },
  entries: [{ key: "2026-10-01:charge:12000:abc", date: "2026-10-01", title: "Monthly fee", amount, kind: "charge" }],
  transfer: { paymentUrl: "https://activenow.example.org/client_panel/settlements", payuOnly: true },
});

function setup() {
  const storage = createMemoryStorage({ now: () => NOW });
  const events = async (prefix: string) => (await storage.listEvents(FAMILY_ID)).filter((event) => event.stream.startsWith(prefix));
  return { storage, events };
}

describe("appendLedger", () => {
  it("appends LedgerObserved and LedgerChecked for the first snapshot", async () => {
    const { storage, events } = setup();
    expect(await appendLedger(storage, FAMILY_ID, { account, snapshot: snapshot(), now: NOW })).toBe(2);
    const [observed] = await events("ledger:");
    expect(observed).toMatchObject({
      stream: ledgerStream(NOW_ACCOUNT), seq: 1, kind: "ledger", day: null, eventType: "LedgerObserved",
      childId: account.child_id, source: "activities-watch",
    });
    expect(observed?.payload).toEqual(snapshot());
    const [check] = await events("check:");
    expect(check).toMatchObject({ stream: ledgerCheckStream(NOW_ACCOUNT), seq: 1, kind: "check", eventType: "LedgerChecked" });
    expect(check?.payload).toEqual({ readAt: NOW.toISOString(), outcome: "ok", entries: 1 });
  });

  it("appends only LedgerChecked for the same snapshot", async () => {
    const { storage, events } = setup();
    await appendLedger(storage, FAMILY_ID, { account, snapshot: snapshot(), now: NOW });
    expect(await appendLedger(storage, FAMILY_ID, { account, snapshot: snapshot(), now: new Date("2026-10-21T08:00:00Z") })).toBe(1);
    expect((await events("ledger:")).map((event) => event.eventType)).toEqual(["LedgerObserved"]);
    expect((await events("check:")).map((event) => event.seq)).toEqual([1, 2]);
  });

  it("appends LedgerChanged and LedgerChecked when one row changes, with the next seq", async () => {
    const { storage, events } = setup();
    await appendLedger(storage, FAMILY_ID, { account, snapshot: snapshot(), now: NOW });
    expect(await appendLedger(storage, FAMILY_ID, { account, snapshot: snapshot(13000), now: NOW })).toBe(2);
    expect((await events("ledger:")).map((event) => [event.seq, event.eventType])).toEqual([[1, "LedgerObserved"], [2, "LedgerChanged"]]);
    expect((await events("check:")).map((event) => event.seq)).toEqual([1, 2]);
  });

  it("makes one appendEvents call", async () => {
    const { storage } = setup();
    let calls = 0;
    const original = storage.appendEvents.bind(storage);
    storage.appendEvents = async (list) => {
      calls += 1;
      return original(list);
    };
    await appendLedger(storage, FAMILY_ID, { account, snapshot: snapshot(), now: NOW });
    expect(calls).toBe(1);
  });
});

describe("appendLedgerFailure", () => {
  it.each(["login_redirect", "block", "error"] as const)("appends only LedgerChecked with outcome %s", async (outcome) => {
    const { storage, events } = setup();
    expect(await appendLedgerFailure(storage, FAMILY_ID, { account, outcome, error: "short reason", now: NOW })).toBe(1);
    expect(await events("ledger:")).toEqual([]);
    const [check] = await events("check:");
    expect(check?.payload).toEqual({ readAt: NOW.toISOString(), outcome, entries: 0, error: "short reason" });
  });

  it("does not change an earlier snapshot and continues the check seq", async () => {
    const { storage, events } = setup();
    await appendLedger(storage, FAMILY_ID, { account, snapshot: snapshot(), now: NOW });
    await appendLedgerFailure(storage, FAMILY_ID, { account, outcome: "block", error: "blocked", now: NOW });
    expect((await events("ledger:")).length).toBe(1);
    expect((await events("check:")).map((event) => event.seq)).toEqual([1, 2]);
  });

  it("keeps a long error short", async () => {
    const { storage, events } = setup();
    await appendLedgerFailure(storage, FAMILY_ID, { account, outcome: "error", error: "x".repeat(900), now: NOW });
    expect(String((await events("check:"))[0]?.payload.error).length).toBeLessThanOrEqual(200);
  });

  it("removes secret placeholders from the error", async () => {
    const { storage, events } = setup();
    await appendLedgerFailure(storage, FAMILY_ID, { account, outcome: "error", error: "bad {{secret:SUPABASE_KEY}} value", now: NOW });
    expect((await events("check:"))[0]?.payload.error).toBe("bad [secret] value");
  });
});
