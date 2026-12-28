/**
 * Payments from saved ledgers are stored with `remindersEnabled` on or off. `remindersEnabled` is the only switch for
 * notifications. All data is invented. Run with `PAYMENT_DEMO=1` to write the stored Payments and the fake Telegram calls
 * to `/tmp/silent-storage.json`.
 */
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fakeRuntime } from "@automations/shared";
import { PAYMENT_NOTICE_TYPES, ledgerCheckStream, paymentsFromJournalHeads, type Fee, type MemoryStorage } from "@automations/librus-data";
import { runActivitiesWatch } from "@tomiwu/activities-watch";
import { runLibrusWatch } from "@tomiwu/librus-watch";
import { createConfigFeeSource } from "./fee-source.ts";
import { prepareLedgerPass } from "./ledger-pass.ts";
import { createTelegramNotifier, type TelegramClient } from "./notifier.ts";
import { createPaymentOutbox } from "./payment-outbox.ts";
import { runPaymentsWatch } from "./run.ts";
import {
  ACCOUNT_ACTIVENOW,
  ACCOUNT_EDUSKY,
  ACCOUNT_MONDO,
  account,
  CHILD1,
  entry,
  FAMILY_ID,
  memoryWith,
  realFee,
  seedLedger,
  snapshot,
} from "./test-fixtures/ledger.ts";

const DEC_10 = new Date("2026-12-10T08:00:00Z");
const DEC_15 = new Date("2026-12-15T08:00:00Z");
const FLAGS = [false, true].flatMap((remindersEnabled) => [false, true].map((paymentPhotos) => ({ remindersEnabled, paymentPhotos })));
type Flags = (typeof FLAGS)[number];

/** Three organizers: ActiveNow (due 15), Edusky (due 12) and Mondo (a balance with no due date). */
async function kit(extraFees: Fee[] = []) {
  const accounts = [account(ACCOUNT_ACTIVENOW, "activenow"), account(ACCOUNT_EDUSKY, "edusky"), account(ACCOUNT_MONDO, "mondo")];
  const storage = memoryWith(accounts, extraFees);
  await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-15", "Dance December", 12000)] }) });
  await seedLedger(storage, { accountId: ACCOUNT_EDUSKY, snapshot: snapshot(ACCOUNT_EDUSKY, { service: "edusky", entries: [entry("2026-12-12", "Club December", 8000)] }) });
  await seedLedger(storage, { accountId: ACCOUNT_MONDO, snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo", balance: -15000 }) });
  const telegram: string[] = [];
  const client: TelegramClient = { call: async (method, params) => void telegram.push(`${method}|${String(params.chat_id)}`) };
  const messenger = { send: async (chatId: string) => void telegram.push(`send|${chatId}`) };
  const run = async (flags: Flags, now: Date, journalPrimary = true) => {
    const runtime = fakeRuntime({ now });
    const { remindersEnabled, paymentPhotos } = flags;
    const pass = await prepareLedgerPass({ runtime, storage, familyId: FAMILY_ID, remindersEnabled, journalPrimary, fallback: createConfigFeeSource() });
    const notifier = remindersEnabled ? createTelegramNotifier(client) : undefined;
    const failures = await runPaymentsWatch({
      runtime, storage, messenger, familyId: FAMILY_ID, source: pass.source, derivedFees: pass.derivedFees, journalPrimary,
      remindersEnabled, notifier, sendQr: paymentPhotos, client: notifier ? client : undefined,
    });
    return { failures, pass, runtime };
  };
  /** A later read of every ledger, so the saved ledgers are fresh on the later day. */
  const refresh = async (at: Date) => {
    const events = [ACCOUNT_ACTIVENOW, ACCOUNT_EDUSKY, ACCOUNT_MONDO].map((accountId) => ({
      familyId: FAMILY_ID, childId: CHILD1, stream: ledgerCheckStream(accountId), seq: 2, kind: "check" as const, day: null,
      eventType: "LedgerChecked", payload: { readAt: at.toISOString(), outcome: "ok", entries: 1 }, contentHash: "h2", source: "activities-watch",
    }));
    await storage.appendEvents(events);
  };
  return { storage, telegram, run, refresh };
}

type Kit = Awaited<ReturnType<typeof kit>>;

const headsOf = (storage: MemoryStorage) => storage.listHeads(FAMILY_ID, { kinds: ["payment"] });
const stored = async (storage: MemoryStorage) =>
  (await headsOf(storage)).map((head) => ({ organizer: head.payload.organizer, amount: head.payload.amount, status: head.payload.status, suppressed: (head.payload.suppressed ?? []) as string[], notified: Boolean(head.payload.notifiedAt), reminded: Boolean(head.payload.remindedAt) }));
const pendingKeys = async (storage: MemoryStorage) => (await storage.pendingNotifications(FAMILY_ID)).map((row) => row.key);

describe("storing payments from saved ledgers", () => {
  it.each(FLAGS)("stores one payment per organizer and runs twice with remindersEnabled=$remindersEnabled paymentPhotos=$paymentPhotos", async (flags) => {
    const { storage, telegram, run } = await kit();
    expect((await run(flags, DEC_10)).failures).toEqual([]);
    await run(flags, DEC_10);
    const payments = await stored(storage);
    expect(payments.map((p) => [p.organizer, p.amount, p.status]).sort()).toEqual([["Dance December", 12000, "pending"], ["Mondo", 15000, "pending"], ["Organizer", 8000, "pending"]]);
    expect(await storage.listEvents(FAMILY_ID, { kinds: ["payment"] })).toHaveLength(flags.remindersEnabled ? 6 : 3);
    expect(telegram.length).toBe(flags.remindersEnabled ? 3 : 0);
    expect(payments.every((p) => p.notified === flags.remindersEnabled)).toBe(true);
    expect(await pendingKeys(storage)).toEqual([]);
  });

  it("derives nothing and warns when dashboardReadJournal is off, with reminders on or off", async () => {
    for (const remindersEnabled of [false, true]) {
      const { storage, run } = await kit();
      const { runtime } = await run({ remindersEnabled, paymentPhotos: false }, DEC_10, false);
      expect(await headsOf(storage)).toEqual([]);
      expect(runtime.logs.filter((log) => log.level === "warn" && log.message.includes("dashboardReadJournal"))).toHaveLength(1);
    }
  });

  it("stores a payment that the organizer shows as paid, with reminders off", async () => {
    const { storage, telegram, run } = await kit();
    const entries = [entry("2026-12-05", "Dance December", 12000), entry("2026-12-06", "Payment", 12000, "payment")];
    await storage.appendEvents([{ familyId: FAMILY_ID, childId: CHILD1, stream: `ledger:${ACCOUNT_ACTIVENOW}`, seq: 2, kind: "ledger", day: null, eventType: "LedgerChanged", payload: { ...snapshot(ACCOUNT_ACTIVENOW, { entries }) }, contentHash: "h3", source: "activities-watch" }]);
    await run({ remindersEnabled: false, paymentPhotos: false }, DEC_10);
    const payments = await stored(storage);
    expect(payments.filter((p) => p.status === "paid").map((p) => p.organizer)).toEqual(["Dance December"]);
    expect(payments.map((p) => p.organizer).sort()).toEqual(["Dance December", "Mondo", "Organizer"]);
    expect(telegram).toEqual([]);
  });
});

describe("turning reminders off and on", () => {
  it("records the due stage as suppressed and sends nothing later: off, on, off, on", async () => {
    const { storage, telegram, run, refresh } = await kit();
    const off = { remindersEnabled: false, paymentPhotos: false };
    const on = { remindersEnabled: true, paymentPhotos: false };
    await run(off, DEC_10);
    expect((await stored(storage)).every((p) => p.suppressed.join() === "notified")).toBe(true);
    await run(on, DEC_10);
    expect(telegram).toEqual([]);
    await refresh(DEC_15);
    await run(off, DEC_15);
    expect((await stored(storage)).every((p) => p.suppressed.join() === "notified,reminded" && !p.notified && !p.reminded)).toBe(true);
    await run(on, DEC_15);
    expect(telegram).toEqual([]);
    expect(await pendingKeys(storage)).toEqual([]);
  });

  it("sends the reminder that becomes due after reminders are on, once, and never the suppressed first stage", async () => {
    const { storage, telegram, run, refresh } = await kit();
    await run({ remindersEnabled: false, paymentPhotos: false }, DEC_10);
    await refresh(DEC_15);
    await run({ remindersEnabled: true, paymentPhotos: false }, DEC_15);
    expect(telegram).toHaveLength(3);
    await run({ remindersEnabled: true, paymentPhotos: false }, DEC_15);
    expect(telegram).toHaveLength(3);
    expect((await stored(storage)).every((p) => p.reminded && !p.notified)).toBe(true);
  });

  it("sends nothing for a payment that is paid or skipped, or of an earlier month, when reminders are on", async () => {
    const { storage, telegram, run, refresh } = await kit();
    const off = { remindersEnabled: false, paymentPhotos: false };
    const { pass } = await run(off, DEC_10);
    const heads = await headsOf(storage);
    const payments = paymentsFromJournalHeads(heads, pass.derivedFees, FAMILY_ID, []);
    const { decidePayment } = await import("./decision.ts");
    const [first] = payments;
    await decidePayment({ storage, familyId: FAMILY_ID, payment: first!, fee: pass.derivedFees.find((fee) => fee.id === first!.feeId)!, decision: "skipped", decidedBy: "1000001", confirmationSource: "parent_telegram", at: DEC_10, journalPrimary: true });
    await refresh(DEC_15);
    await run({ remindersEnabled: true, paymentPhotos: false }, DEC_15);
    expect(telegram).toHaveLength(2);
    telegram.length = 0;
    await storage.enqueueNotification({ key: `payment:${payments[1]!.id}:1000001`, familyId: FAMILY_ID, chatId: "1000001", text: "Old" });
    await run({ remindersEnabled: true, paymentPhotos: false }, new Date("2027-01-12T08:00:00Z"));
    expect(telegram.filter((call) => !call.startsWith("send|"))).toEqual([]);
    expect(await pendingKeys(storage)).toEqual([]);
  });

  it("sends one message for one payment and recipient when both stages are due", async () => {
    const { storage, telegram, run, refresh } = await kit();
    await refresh(DEC_15);
    await run({ remindersEnabled: true, paymentPhotos: false }, DEC_15);
    expect(telegram).toHaveLength(3);
    expect((await stored(storage)).every((p) => p.reminded && p.suppressed.join() === "notified")).toBe(true);
  });
});

const LEGACY_KEYS = ["fetch-cap:2026-12-09:1000001", "failure:ledger:a1:2026-12-09:1000001", "refund-check:p1:1000001", "cancel-notice:p1:3:1000001", "payment:p1:1000001", "payment:p1:1000001:reminder", "payments-notice:fetch-cap:2026-12-09:1000001"];
const FEE = realFee();
const OTHER_KEYS = ["report:c1:2026-12-09:1000001", `failure:${ACCOUNT_ACTIVENOW}:2026-12-09:1000001`];

async function queueOld(storage: MemoryStorage): Promise<void> {
  const keys = [...LEGACY_KEYS, `failure:${FEE.id}:2026-12-09:1000001`, ...OTHER_KEYS];
  await storage.enqueueNotifications(keys.map((key) => ({ key, familyId: FAMILY_ID, chatId: "1000001", text: "Example text" })));
}

describe("queued payment entries and the delivery owner", () => {
  it("retires the queued payment entries when reminders are off, with no Telegram call and no sent time", async () => {
    const { storage, telegram, run } = await kit([FEE]);
    await queueOld(storage);
    await run({ remindersEnabled: false, paymentPhotos: true }, DEC_10);
    expect(telegram).toEqual([]);
    expect(await pendingKeys(storage)).toEqual(OTHER_KEYS);
    expect((await stored(storage)).some((p) => p.notified || p.reminded)).toBe(false);
    await run({ remindersEnabled: true, paymentPhotos: false }, DEC_10);
    expect(telegram).toEqual(["send|1000001", "send|1000001"]);
  });

  it("leaves payment entries to payments-watch when librus-watch and activities-watch deliver", async () => {
    const storage = memoryWith([], [FEE]);
    await queueOld(storage);
    const sent: string[] = [];
    const messenger = { send: async (_chat: string, text: string) => void sent.push(text) };
    const deps = { runtime: fakeRuntime({ now: DEC_10 }), storage, messenger, familyId: FAMILY_ID };
    await runLibrusWatch(deps);
    await runActivitiesWatch(deps);
    expect(sent).toEqual(["Example text", "Example text"]);
    expect(await pendingKeys(storage)).toEqual([...LEGACY_KEYS, `failure:${FEE.id}:2026-12-09:1000001`]);
  });

  it("delivers the queued payment entries when reminders are on", async () => {
    const { storage, telegram, run } = await kit([FEE]);
    await queueOld(storage);
    await run({ remindersEnabled: true, paymentPhotos: false }, DEC_10);
    expect(await pendingKeys(storage)).toEqual([]);
    // 10 queued entries; the two `payment:` keys have no known Payment and retire without a send.
    expect(telegram.filter((call) => call.startsWith("send|"))).toHaveLength(8);
  });
});

describe("every payment notification type", () => {
  const parts = ["p1", "2026-12-10", "1000001"];
  for (const flags of FLAGS) {
    it.each(PAYMENT_NOTICE_TYPES)(`%s with remindersEnabled=${flags.remindersEnabled} paymentPhotos=${flags.paymentPhotos}`, async (type) => {
      const storage = memoryWith([]);
      const added = await createPaymentOutbox(storage, flags.remindersEnabled).enqueue(type, type.startsWith("payment") ? ["p1", "1000001"] : parts, { familyId: FAMILY_ID, chatId: "1000001", text: "Example text" });
      const marker = type === "cancel-edit";
      expect(added).toBe(flags.remindersEnabled || marker);
      expect(await storage.pendingNotifications(FAMILY_ID)).toHaveLength(added ? 1 : 0);
    });
  }
});

describe("demo output", () => {
  it.runIf(process.env.PAYMENT_DEMO === "1")("writes the stored payments and the fake Telegram calls to /tmp/silent-storage.json", async () => {
    const result: Record<string, unknown> = {};
    for (const remindersEnabled of [false, true]) {
      const demo: Kit = await kit();
      await demo.run({ remindersEnabled, paymentPhotos: false }, DEC_10);
      result[remindersEnabled ? "remindersOn" : "remindersOff"] = { storedPayments: await stored(demo.storage), telegramCalls: demo.telegram };
    }
    writeFileSync("/tmp/silent-storage.json", `${JSON.stringify(result, null, 2)}\n`);
    expect((result.remindersOff as { telegramCalls: string[] }).telegramCalls).toEqual([]);
  });
});
