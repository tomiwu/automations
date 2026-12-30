import { describe, expect, it } from "vitest";
import { fakeRuntime } from "@automations/shared";
import type { Fee } from "@automations/librus-data";
import { createConfigFeeSource } from "./fee-source.ts";
import { prepareLedgerPass } from "./ledger-pass.ts";
import { runPayments } from "./engine.ts";
import {
  ACCOUNT_ACTIVENOW,
  ACCOUNT_MONDO,
  account,
  entry,
  FAMILY_ID,
  hoursBefore,
  memoryWith,
  NIP,
  NOW,
  NRB,
  realFee,
  seedLedger,
  snapshot,
} from "./test-fixtures/ledger.ts";

const activenow = account(ACCOUNT_ACTIVENOW, "activenow");
const mondo = account(ACCOUNT_MONDO, "mondo");

async function pass(storage: ReturnType<typeof memoryWith>, options: { reminders?: boolean; journalPrimary?: boolean } = {}) {
  const runtime = fakeRuntime({ now: NOW });
  const ledger = await prepareLedgerPass({
    runtime,
    storage,
    familyId: FAMILY_ID,
    remindersEnabled: options.reminders ?? true,
    journalPrimary: options.journalPrimary ?? true,
    fallback: createConfigFeeSource(),
  });
  await runPayments({ remindersEnabled: options.reminders ?? true, familyId: FAMILY_ID, storage, source: ledger.source, now: NOW, journalPrimary: true, derivedFees: ledger.derivedFees });
  return { runtime, ledger };
}

const heads = async (storage: ReturnType<typeof memoryWith>) => storage.listHeads(FAMILY_ID, { kinds: ["payment"] });
const outbox = async (storage: ReturnType<typeof memoryWith>) => (await storage.pendingNotifications(FAMILY_ID)).map((row) => `${row.key}|${row.text}`);

describe("runPayments from a saved ledger", () => {
  it("makes one PaymentDue and queues one prompt for one open charge", async () => {
    const storage = memoryWith([activenow]);
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-15", "Dance December", 12000)] }) });
    await pass(storage);
    const [head] = await heads(storage);
    expect(head).toMatchObject({ eventType: "PaymentDue", payload: { status: "pending", amount: 12000, organizer: "Dance December", dueDay: 15 } });
    const rows = await outbox(storage);
    expect(rows.filter((row) => row.startsWith("payment:"))).toHaveLength(1);
    expect(rows[0]).toContain("120.00 PLN");
    await pass(storage);
    expect(await heads(storage)).toHaveLength(1);
    expect((await outbox(storage)).filter((row) => row.startsWith("payment:"))).toHaveLength(1);
  });

  it("stores the Payment and queues nothing when reminders are off", async () => {
    const storage = memoryWith([activenow]);
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-15", "Dance", 12000)] }) });
    await pass(storage, { reminders: false });
    expect((await heads(storage)).map((head) => head.payload.status)).toEqual(["pending"]);
    expect(await outbox(storage)).toEqual([]);
  });

  it("derives nothing and logs one warning when the Journal is not primary", async () => {
    const storage = memoryWith([activenow]);
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-15", "Dance", 12000)] }) });
    const { runtime, ledger } = await pass(storage, { journalPrimary: false });
    expect(ledger.derivedFees).toEqual([]);
    expect(runtime.logs.filter((log) => log.level === "warn")).toHaveLength(1);
    expect(await heads(storage)).toEqual([]);
  });

  it("settles a covered charge with no prompt", async () => {
    const storage = memoryWith([activenow]);
    const entries = [entry("2026-12-05", "Dance", 5000), entry("2026-12-06", "Payment", 5000, "payment")];
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries }) });
    await pass(storage);
    const [head] = await heads(storage);
    expect(head?.payload).toMatchObject({ status: "paid", decidedBy: "organizer:activenow" });
    expect((await outbox(storage)).filter((row) => row.startsWith("payment:"))).toEqual([]);
  });

  it("lets a real Fee row win and uses its data", async () => {
    const fee = realFee({ accountId: ACCOUNT_ACTIVENOW, title: "Dance", nip: NIP });
    const storage = memoryWith([activenow], [fee]);
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-15", "Dance", 12000)] }) });
    const { ledger } = await pass(storage);
    expect(ledger.derivedFees).toEqual([]);
    const all = await heads(storage);
    expect(all).toHaveLength(1);
    expect(all[0]?.payload).toMatchObject({ feeId: fee.id, amount: 12000 });
  });

  it("derives one balance Payment for Mondo with no invented due date, then PaymentChanged without a second prompt", async () => {
    const storage = memoryWith([mondo]);
    await seedLedger(storage, { accountId: ACCOUNT_MONDO, snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo", balance: -15000 }) });
    await pass(storage);
    const [first] = await heads(storage);
    expect(first).toMatchObject({ eventType: "PaymentDue", payload: { amount: 15000, dueDay: null } });
    expect(first?.day).toBeNull();
    expect((await outbox(storage)).filter((row) => row.startsWith("payment:"))[0]).not.toMatch(/due/);
    // A later read with a changed balance.
    await storage.appendEvents([
      { familyId: FAMILY_ID, childId: first!.childId, stream: `ledger:${ACCOUNT_MONDO}`, seq: 2, kind: "ledger", day: null, eventType: "LedgerChanged", payload: { ...snapshot(ACCOUNT_MONDO, { service: "mondo", balance: -18000 }) }, contentHash: "h2", source: "activities-watch" },
    ]);
    await pass(storage);
    const all = await heads(storage);
    expect(all).toHaveLength(1);
    expect(all[0]).toMatchObject({ eventType: "PaymentChanged", payload: { amount: 18000, status: "pending" } });
    expect((await outbox(storage)).filter((row) => row.startsWith("payment:") && !row.includes(":reminder"))).toHaveLength(1);
  });

  it("settles a pending balance Payment when the balance is not negative", async () => {
    const storage = memoryWith([mondo]);
    await seedLedger(storage, { accountId: ACCOUNT_MONDO, snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo", balance: -15000 }) });
    await pass(storage);
    await storage.appendEvents([
      { familyId: FAMILY_ID, childId: (await heads(storage))[0]!.childId, stream: `ledger:${ACCOUNT_MONDO}`, seq: 2, kind: "ledger", day: null, eventType: "LedgerChanged", payload: { ...snapshot(ACCOUNT_MONDO, { service: "mondo", balance: 0 }) }, contentHash: "h2", source: "activities-watch" },
    ]);
    await pass(storage);
    expect((await heads(storage))[0]?.payload).toMatchObject({ status: "paid", decidedBy: "organizer:mondo" });
  });

  it("names the service of the Account in decidedBy for a settled balance Payment of a non-ActiveNow service", async () => {
    const storage = memoryWith([mondo]);
    await seedLedger(storage, { accountId: ACCOUNT_MONDO, snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo", balance: -15000 }) });
    await pass(storage);
    await storage.appendEvents([
      { familyId: FAMILY_ID, childId: (await heads(storage))[0]!.childId, stream: `ledger:${ACCOUNT_MONDO}`, seq: 2, kind: "ledger", day: null, eventType: "LedgerChanged", payload: { ...snapshot(ACCOUNT_MONDO, { service: "mondo", balance: 0 }) }, contentHash: "h2", source: "activities-watch" },
    ]);
    await pass(storage);
    const decidedBy = (await heads(storage))[0]?.payload.decidedBy;
    expect(decidedBy).toBe("organizer:mondo");
    expect(decidedBy).not.toBe("organizer:activenow");
  });

  it("uses organizer:unknown, never a fixed organizer, when the source does not know the service", async () => {
    const storage = memoryWith([mondo]);
    await seedLedger(storage, { accountId: ACCOUNT_MONDO, snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo", balance: -15000 }) });
    const first = await pass(storage);
    await storage.appendEvents([
      { familyId: FAMILY_ID, childId: (await heads(storage))[0]!.childId, stream: `ledger:${ACCOUNT_MONDO}`, seq: 2, kind: "ledger", day: null, eventType: "LedgerChanged", payload: { ...snapshot(ACCOUNT_MONDO, { service: "mondo", balance: 0 }) }, contentHash: "h2", source: "activities-watch" },
    ]);
    const ledger = await prepareLedgerPass({ runtime: first.runtime, storage, familyId: FAMILY_ID, remindersEnabled: true, journalPrimary: true, fallback: createConfigFeeSource() });
    const { serviceOf: _unknown, ...withoutService } = ledger.source;
    await runPayments({ remindersEnabled: true, familyId: FAMILY_ID, storage, source: withoutService, now: NOW, journalPrimary: true, derivedFees: ledger.derivedFees });
    expect((await heads(storage))[0]?.payload).toMatchObject({ status: "paid", decidedBy: "organizer:unknown" });
  });

  it("does not make a Payment for a zero balance", async () => {
    const storage = memoryWith([mondo]);
    await seedLedger(storage, { accountId: ACCOUNT_MONDO, snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo", balance: 0 }) });
    await pass(storage);
    expect(await heads(storage)).toEqual([]);
  });
});

describe("freshness of the saved ledger", () => {
  const withEntries = snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-15", "Dance", 12000)] });

  it("makes a Payment for a check head of 10 hours with outcome ok", async () => {
    const storage = memoryWith([activenow]);
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: withEntries, readAt: hoursBefore(10) });
    await pass(storage);
    expect(await heads(storage)).toHaveLength(1);
  });

  it("accepts exactly 26 hours", async () => {
    const storage = memoryWith([activenow]);
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: withEntries, readAt: hoursBefore(26) });
    await pass(storage);
    expect(await heads(storage)).toHaveLength(1);
  });

  const cases: [string, { readAt?: string; outcome?: "login_redirect" | "block" | "error"; noCheck?: boolean }][] = [
    ["30 hours old", { readAt: hoursBefore(30) }],
    ["missing", { noCheck: true }],
    ["login_redirect", { outcome: "login_redirect" }],
    ["block", { outcome: "block" }],
    ["error", { outcome: "error" }],
  ];
  for (const [name, options] of cases) {
    it(`makes no Payment and one daily failure notice when the check head is ${name}`, async () => {
      const storage = memoryWith([activenow]);
      await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: withEntries, ...options });
      await pass(storage);
      await pass(storage);
      expect(await heads(storage)).toEqual([]);
      const rows = await outbox(storage);
      expect(rows.filter((row) => row.startsWith(`failure:ledger:${ACCOUNT_ACTIVENOW}:2026-12-10:1000001|`))).toHaveLength(1);
      expect(rows.some((row) => row.startsWith("payment:"))).toBe(false);
    });
  }

  it("cancels no pending Payment when the ledger is not fresh any more", async () => {
    const storage = memoryWith([activenow]);
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: withEntries, readAt: hoursBefore(1) });
    await pass(storage);
    await storage.appendEvents([
      { familyId: FAMILY_ID, childId: (await heads(storage))[0]!.childId, stream: `check:activities-watch:ledger:${ACCOUNT_ACTIVENOW}`, seq: 2, kind: "check", day: null, eventType: "LedgerChecked", payload: { readAt: hoursBefore(0.5), outcome: "block", entries: 0 }, contentHash: "h3", source: "activities-watch" },
    ]);
    await pass(storage);
    await pass(storage);
    await pass(storage);
    expect((await heads(storage))[0]?.payload).toMatchObject({ status: "pending" });
  });

  it("sends no failure notice for an Account that no Fee and no derive mode uses", async () => {
    const storage = memoryWith([activenow]);
    await pass(storage, { reminders: false });
    expect(await outbox(storage)).toEqual([]);
  });

  it("makes no Payment for a real Fee of an Account whose ledger is not fresh", async () => {
    const fee: Fee = realFee({ accountId: ACCOUNT_ACTIVENOW, title: "Dance", amounts: { "2026-12": 9900 } });
    const storage = memoryWith([activenow], [fee]);
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: withEntries, readAt: hoursBefore(40) });
    await pass(storage);
    expect(await heads(storage)).toEqual([]);
    expect((await outbox(storage)).some((row) => row.startsWith("failure:ledger:"))).toBe(true);
  });
});

describe("no-login Fee rows", () => {
  it("queue a neutral scheduled reminder that never says unpaid", async () => {
    const fee = realFee({ amounts: { "2026-12": 9900 }, notifyDay: 1, reminderDay: 5 });
    const storage = memoryWith([], [fee]);
    await pass(storage);
    const texts = (await outbox(storage)).filter((row) => row.startsWith("payment:"));
    expect(texts).toHaveLength(1);
    for (const text of texts) {
      expect(text).toContain("Check if already paid");
      expect(text.toLowerCase()).not.toMatch(/not paid|unpaid|overdue/);
    }
  });
});

describe("ledger settled path with a real Fee", () => {
  it("takes the amount of the open charges and the transfer data of the Fee", async () => {
    const fee = realFee({ accountId: ACCOUNT_ACTIVENOW, title: "Dance" });
    const storage = memoryWith([activenow], [fee]);
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { transfer: { account: "00" }, entries: [entry("2026-12-02", "Dance", 4000), entry("2026-12-03", "Dance", 6000)] }) });
    await pass(storage);
    expect((await heads(storage))[0]?.payload).toMatchObject({ amount: 10000, feeId: fee.id });
    expect(NRB).toHaveLength(26);
  });
});
