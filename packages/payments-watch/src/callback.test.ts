import { createMemoryStorage } from "@automations/librus-data";
import type { Fee } from "@automations/librus-data";
import type { Config } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { runPayments } from "./engine.ts";
import { handlePaymentCallback, type CallbackQuery } from "./callback.ts";
import type { TelegramClient, TelegramParams } from "./notifier.ts";

const FAMILY_ID = "00000000-0000-4000-8000-000000000001";
const CHILD1 = "00000000-0000-4000-8000-0000000000c1";
const CHILD2 = "00000000-0000-4000-8000-0000000000c2";

const config: Config = {
  family: { id: FAMILY_ID, name: "Example Family", timezone: "Europe/Warsaw", default_language: "en" },
  children: [
    { id: CHILD1, family_id: FAMILY_ID, name: "Child One", has_librus: true, calendar_id: null },
    { id: CHILD2, family_id: FAMILY_ID, name: "Child Two", has_librus: true, calendar_id: null },
  ],
  accounts: [],
  activities: [],
  recipients: [
    { id: "r1", family_id: FAMILY_ID, telegram_chat_id: "1000001", language: "en", child_ids: [CHILD1] },
    { id: "r2", family_id: FAMILY_ID, telegram_chat_id: "1000002", language: "pl", child_ids: [CHILD2] },
  ],
};

const fee: Fee = {
  id: "00000000-0000-4000-8000-0000000000f1",
  familyId: FAMILY_ID,
  childId: CHILD1,
  organizer: "Example Organizer",
  recipientName: "Example Recipient",
  nip: null,
  account: "61109010140000071219812874",
  title: "Example fee",
  dueDay: 20,
  notifyDay: 10,
  reminderDay: 14,
  amounts: { "2025-02": 15050 },
  sourceUrl: null,
  accountId: null,
  enabled: true,
};

async function setup() {
  const storage = createMemoryStorage({ configs: [config] });
  storage.setFee(fee);
  const payment = await storage.upsertPayment({
    familyId: FAMILY_ID,
    feeId: fee.id,
    month: "2025-02",
    amount: 15050,
    amountSource: "config",
  });
  const calls: Array<{ method: string; params: TelegramParams }> = [];
  const client: TelegramClient = {
    async call(method, params) {
      calls.push({ method, params });
    },
  };
  const events = async () => (await storage.listEvents(FAMILY_ID, { kinds: ["payment"] })).map((event) => event.eventType);
  const handle = (query: Partial<CallbackQuery>) =>
    handlePaymentCallback(
      { familyId: FAMILY_ID, storage, client },
      { id: "q1", data: `pay:${payment.id}:paid`, chatId: "1000001", messageId: 7, caption: "Caption", ...query },
    );
  const status = async () => (await storage.listPayments(FAMILY_ID))[0];
  return { payment, calls, client, handle, status, events, storage };
}

describe("handlePaymentCallback", () => {
  it("does not handle data without the pay: prefix", async () => {
    const { handle, calls } = await setup();
    expect(await handle({ data: "other:1" })).toBe(false);
    expect(calls).toEqual([]);
  });

  it("marks the Payment as paid for a Recipient of the Child, edits the message and removes the buttons", async () => {
    const { handle, calls, status } = await setup();
    expect(await handle({})).toBe(true);
    expect(await status()).toMatchObject({ status: "paid", decidedBy: "1000001" });
    expect(calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "editMessageCaption"]);
    expect(calls[1]?.params).toEqual({
      chat_id: "1000001",
      message_id: 7,
      caption: "Caption\nStatus: paid",
      reply_markup: { inline_keyboard: [] },
    });
  });

  it("marks the Payment as skipped", async () => {
    const { handle, payment, status } = await setup();
    await handle({ data: `pay:${payment.id}:skip` });
    expect((await status())?.status).toBe("skipped");
  });

  it("updates the Journal only when journalPrimary is set", async () => {
    const { storage, payment, client } = await setup();
    await storage.appendEvents([
      {
        familyId: FAMILY_ID,
        childId: CHILD1,
        stream: `payment:${CHILD1}:${fee.id}:2025-02`,
        seq: 1,
        kind: "payment",
        day: "2025-02-20",
        eventType: "PaymentDue",
        payload: {
          status: "pending",
          amount: 15050,
          amountSource: "config",
          feeId: fee.id,
          month: "2025-02",
          notifiedAt: null,
          remindedAt: null,
          decidedAt: null,
          decidedBy: null,
        },
        contentHash: "h-due",
        source: "payments-watch",
      },
    ]);
    const journalTypes = async () =>
      (await storage.listEvents(FAMILY_ID, { kinds: ["payment"] })).map((event) => event.eventType);
    const query = { id: "q1", data: `pay:${payment.id}:paid`, chatId: "1000001", messageId: 7, caption: "Caption" };
    expect(await handlePaymentCallback({ familyId: FAMILY_ID, storage, client, journalPrimary: true }, query)).toBe(true);
    expect((await storage.listPayments(FAMILY_ID))[0]?.status).toBe("pending");
    expect(await journalTypes()).toContain("PaymentPaid");
  });

  it("gives an error answer and changes nothing for a chat that is not a Recipient of the Child", async () => {
    const { handle, calls, status } = await setup();
    await handle({ chatId: "1000002" });
    expect((await status())?.status).toBe("pending");
    expect(calls).toEqual([
      { method: "answerCallbackQuery", params: { callback_query_id: "q1", text: "Nie możesz zmienić tej płatności.", show_alert: true } },
    ]);
  });

  it("gives an error answer for a chat that is not a Recipient", async () => {
    const { handle, calls, status } = await setup();
    await handle({ chatId: "1999999" });
    expect((await status())?.status).toBe("pending");
    expect(calls[0]?.params).toMatchObject({ text: "You cannot change this Payment.", show_alert: true });
  });

  it("does not change the status on a second press", async () => {
    const { handle, calls, payment, status } = await setup();
    await handle({});
    calls.length = 0;
    await handle({ data: `pay:${payment.id}:skip` });
    expect(await status()).toMatchObject({ status: "paid", decidedBy: "1000001" });
    expect(calls).toEqual([
      { method: "answerCallbackQuery", params: { callback_query_id: "q1", text: "This Payment has a status already.", show_alert: true } },
    ]);
  });

  it("answers with an error for an unknown Payment or a bad action", async () => {
    const { handle, calls, payment, status } = await setup();
    await handle({ data: "pay:missing:paid" });
    await handle({ data: `pay:${payment.id}:other` });
    expect((await status())?.status).toBe("pending");
    expect(calls.map((call) => call.params.text)).toEqual(["This Payment does not exist.", "This Payment does not exist."]);
  });

  it("edits only the status line when the message has no caption", async () => {
    const { handle, calls } = await setup();
    await handle({ caption: undefined });
    expect(calls[1]?.params).toMatchObject({ caption: "Status: paid" });
  });

  it("appends PaymentDue and the decision for a Payment without a head, in one call", async () => {
    const { handle, events, status } = await setup();
    await handle({});
    expect(await events()).toEqual(["PaymentDue", "PaymentPaid"]);
    expect((await status())?.status).toBe("paid");
  });

  it("appends one decision event only, after the head, and nothing on a second press", async () => {
    const { handle, events, payment, storage } = await setup();
    await runPayments({
      remindersEnabled: true,
      storage,
      familyId: FAMILY_ID,
      now: new Date("2025-02-12T08:00:00Z"),
      source: { amountFor: async () => ({ feeId: fee.id, month: "2025-02", amount: 15050, source: "config" }) },
    });
    expect(await events()).toEqual(["PaymentDue"]);
    await handle({ data: `pay:${payment.id}:skip` });
    await handle({});
    expect(await events()).toEqual(["PaymentDue", "PaymentSkipped"]);
  });

  it("appends nothing for a non-Recipient", async () => {
    const { handle, events } = await setup();
    await handle({ chatId: "1000002" });
    expect(await events()).toEqual([]);
  });

  it("answers already and keeps the Payment pending when the append has a seq conflict", async () => {
    const { handle, calls, status, storage } = await setup();
    storage.appendEvents = async () => {
      throw new Error("seq conflict");
    };
    await handle({});
    expect((await status())?.status).toBe("pending");
    expect(calls[0]?.params).toMatchObject({ text: "This Payment has a status already." });
  });
});

describe("handlePaymentCallback for a Payment from a saved ledger", () => {
  async function derivedSetup() {
    const { prepareLedgerPass } = await import("./ledger-pass.ts");
    const { createConfigFeeSource } = await import("./fee-source.ts");
    const { fakeRuntime } = await import("@automations/shared");
    const kit = await import("./test-fixtures/ledger.ts");
    const storage = kit.memoryWith([kit.account(kit.ACCOUNT_ACTIVENOW, "activenow")]);
    await kit.seedLedger(storage, { accountId: kit.ACCOUNT_ACTIVENOW, snapshot: kit.snapshot(kit.ACCOUNT_ACTIVENOW, { entries: [kit.entry("2026-12-15", "Dance", 12000)] }) });
    const pass = await prepareLedgerPass({ runtime: fakeRuntime({ now: kit.NOW }), storage, familyId: kit.FAMILY_ID, remindersEnabled: true, journalPrimary: true, fallback: createConfigFeeSource() });
    await runPayments({ remindersEnabled: true, familyId: kit.FAMILY_ID, storage, source: pass.source, now: kit.NOW, journalPrimary: true, derivedFees: pass.derivedFees });
    const [head] = await storage.listHeads(kit.FAMILY_ID, { kinds: ["payment"] });
    const { paymentIdForStream } = await import("@automations/librus-data");
    const calls: Array<{ method: string; params: TelegramParams }> = [];
    const client: TelegramClient = { call: async (method, params) => void calls.push({ method, params }) };
    return { storage, kit, calls, client, id: paymentIdForStream(head!.stream) };
  }

  it("marks a derived Payment paid with a text message edit (no caption)", async () => {
    const { storage, kit, calls, client, id } = await derivedSetup();
    const query = { id: "q1", data: `pay:${id}:paid`, chatId: "1000001", messageId: 9, text: "Payment text" };
    expect(await handlePaymentCallback({ familyId: kit.FAMILY_ID, storage, client, journalPrimary: true }, query)).toBe(true);
    expect(calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "editMessageText"]);
    expect(calls[1]?.params).toMatchObject({ text: "Payment text\nStatus: paid" });
    const [head] = await storage.listHeads(kit.FAMILY_ID, { kinds: ["payment"] });
    expect(head).toMatchObject({ eventType: "PaymentPaid", payload: { status: "paid", decidedBy: "1000001" } });
  });

  it("answers with the status only when a text message has no text either", async () => {
    const { storage, kit, calls, client, id } = await derivedSetup();
    await handlePaymentCallback({ familyId: kit.FAMILY_ID, storage, client, journalPrimary: true }, { id: "q2", data: `pay:${id}:skip`, chatId: "1000001", messageId: 9 });
    expect(calls[1]).toMatchObject({ method: "editMessageCaption", params: { caption: "Status: skipped" } });
  });
});
