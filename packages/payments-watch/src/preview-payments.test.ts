import { describe, expect, it } from "vitest";
import type { MemoryStorage } from "@automations/librus-data";
import { previewPayments } from "./preview-payments.ts";
import {
  ACCOUNT_ACTIVENOW,
  ACCOUNT_EDUSKY,
  ACCOUNT_MONDO,
  account,
  entry,
  hoursBefore,
  memoryWith,
  NOW,
  NRB,
  realFee,
  seedLedger,
  snapshot,
  FAMILY_ID,
} from "./test-fixtures/ledger.ts";

const WRITES = ["appendEvents", "enqueueNotification", "enqueueNotifications", "markDelivered", "markDeliveredMany", "upsertPayment", "setPaymentStatus", "recordMessageId", "markPaymentSent"] as const;

/** A storage that throws on each write method. The preview must not call one. */
function readOnly(storage: MemoryStorage): MemoryStorage {
  const guarded: MemoryStorage = { ...storage };
  for (const name of WRITES) (guarded as unknown as Record<string, unknown>)[name] = () => {
    throw new Error(`write called: ${name}`);
  };
  return guarded;
}

async function setup() {
  const storage = memoryWith(
    [account(ACCOUNT_ACTIVENOW, "activenow"), account(ACCOUNT_MONDO, "mondo"), account(ACCOUNT_EDUSKY, "edusky")],
    [realFee({ id: "00000000-0000-4000-8000-0000000000f9", organizer: "No Login Organizer", amounts: { "2026-12": 8000, "2027-01": 8000 }, dueDay: 12, notifyDay: 5 })],
  );
  await seedLedger(storage, {
    accountId: ACCOUNT_ACTIVENOW,
    snapshot: snapshot(ACCOUNT_ACTIVENOW, { transfer: { payuOnly: true, paymentUrl: "https://organizer.example.org/pay" }, entries: [entry("2026-12-05", "Dance", 5000), entry("2027-01-05", "Dance", 5000)] }),
  });
  await seedLedger(storage, { accountId: ACCOUNT_MONDO, snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo", balance: -3000 }) });
  await seedLedger(storage, { accountId: ACCOUNT_EDUSKY, outcome: "block", readAt: hoursBefore(2) });
  return storage;
}

describe("previewPayments", () => {
  it("lists every category with counts and writes nothing", async () => {
    const storage = await setup();
    const preview = await previewPayments({ storage: readOnly(storage), familyId: FAMILY_ID, now: () => NOW }, {});
    expect(preview.generatedAt).toBe(NOW.toISOString());
    const statuses = preview.items.map((item) => item.status);
    expect(new Set(statuses)).toEqual(new Set(["due", "upcoming", "scheduled_unverified", "could_not_check"]));
    expect(preview.summary).toMatchObject({ total: preview.items.length, could_not_check: 1, scheduled_unverified: 2 });
    expect(preview.summary.due + preview.summary.upcoming + preview.summary.scheduled_unverified + preview.summary.could_not_check).toBe(preview.items.length);
    expect(await storage.pendingNotifications(FAMILY_ID)).toEqual([]);
    expect(await storage.listHeads(FAMILY_ID, { kinds: ["payment"] })).toEqual([]);
  });

  it("gives text for ActiveNow and Mondo, no due date for the balance, and could_not_check with a reason", async () => {
    const preview = await previewPayments({ storage: await setup(), familyId: FAMILY_ID, now: () => NOW });
    const find = (organizer: string) => preview.items.filter((item) => item.organizer === organizer);
    expect(find("Dance").map((item) => [item.delivery, item.status, item.dueDate])).toEqual([["text", "due", "2026-12-05"], ["text", "upcoming", "2027-01-05"]]);
    expect(find("Mondo")[0]).toMatchObject({ amount: 3000, dueDate: null, delivery: "text", status: "due" });
    expect(find("edusky")[0]).toMatchObject({ amount: null, status: "could_not_check", reason: "block", delivery: "text" });
    expect(find("No Login Organizer")[0]).toMatchObject({ delivery: "qr", status: "scheduled_unverified", dueDate: "2026-12-12" });
    expect(NRB).toHaveLength(26);
  });

  it("sets partial true when a ledger is not fresh, and false when every ledger is fresh", async () => {
    const storage = await setup();
    expect((await previewPayments({ storage, familyId: FAMILY_ID, now: () => NOW })).partial).toBe(true);
    const fresh = memoryWith([account(ACCOUNT_ACTIVENOW, "activenow")], []);
    await seedLedger(fresh, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-05", "Dance", 5000)] }) });
    expect((await previewPayments({ storage: fresh, familyId: FAMILY_ID, now: () => NOW })).partial).toBe(false);
  });

  it("takes the amount of a real Fee with an Account from the fresh ledger, and no item for a settled month", async () => {
    const storage = memoryWith([account(ACCOUNT_ACTIVENOW, "activenow")], [realFee({ accountId: ACCOUNT_ACTIVENOW, title: "Dance" })]);
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-05", "Dance", 5000)] }) });
    const preview = await previewPayments({ storage, familyId: FAMILY_ID, now: () => NOW });
    expect(preview.items).toMatchObject([{ amount: 5000, delivery: "qr", status: "due" }]);
    const paid = memoryWith([account(ACCOUNT_ACTIVENOW, "activenow")], [realFee({ accountId: ACCOUNT_ACTIVENOW, title: "Dance" })]);
    await seedLedger(paid, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-05", "Dance", 5000), entry("2026-12-06", "Pay", 5000, "payment")] }) });
    expect((await previewPayments({ storage: paid, familyId: FAMILY_ID, now: () => NOW })).items).toEqual([]);
  });

  it("rejects input keys", async () => {
    await expect(previewPayments({ storage: await setup(), familyId: FAMILY_ID, now: () => NOW }, { month: "2026-12" })).rejects.toThrow();
  });
});
