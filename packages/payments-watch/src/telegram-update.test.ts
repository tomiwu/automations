import { readFileSync } from "node:fs";
import { createMemoryStorage, type JournalEvent } from "@automations/librus-data";
import { fakeRuntime, type Account, type Config } from "@automations/shared";
import { handleTelegramWebhook } from "@tomiwu/librus-watch";
import { describe, expect, it } from "vitest";
import { loadDashboardPayments } from "./dashboard-source.ts";
import { listEffectiveFees } from "./effective-fees.ts";
import { createConfigFeeSource } from "./fee-source.ts";
import { prepareLedgerPass } from "./ledger-pass.ts";
import { LEDGER_SERVICES } from "./ledger-view.ts";
import { runPaymentsWatch } from "./run.ts";
import { account, config as ledgerConfig, NOW, seedLedger } from "./test-fixtures/ledger.ts";
import { UNPAID_LEDGER_FIXTURES } from "./test-fixtures/dashboard-derived.ts";
import { handleTelegramUpdate, type UpdateDeps } from "./telegram-update.ts";
import type { TelegramParams } from "./notifier.ts";

const FAMILY_ID = "00000000-0000-4000-8000-000000000001";
const CHILD1 = "00000000-0000-4000-8000-0000000000c1";
const FEE_ID = "00000000-0000-4000-8000-0000000000f1";
const config: Config = {
  family: { id: FAMILY_ID, name: "Example Family", timezone: "Europe/Warsaw", default_language: "en" },
  children: [{ id: CHILD1, family_id: FAMILY_ID, name: "Child One", has_librus: true, calendar_id: null }],
  accounts: [],
  activities: [],
  recipients: [{ id: "r1", family_id: FAMILY_ID, telegram_chat_id: "1000001", language: "en", child_ids: [CHILD1] }],
};

async function setup() {
  const storage = createMemoryStorage({ configs: [config] });
  storage.setFee({
    id: FEE_ID,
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
    amounts: {},
    sourceUrl: null,
    accountId: null,
    enabled: true,
  });
  const payment = await storage.upsertPayment({ familyId: FAMILY_ID, feeId: FEE_ID, month: "2026-01", amount: 15050, amountSource: "config" });
  const calls: Array<{ method: string; params: TelegramParams }> = [];
  const logs: string[] = [];
  const deps: UpdateDeps = {
    callback: { familyId: FAMILY_ID, storage, client: { call: async (method, params) => void calls.push({ method, params }) } },
    log: (message) => logs.push(message),
  };
  return { storage, deps, calls, logs, paymentId: payment.id };
}

const press = (data: string, extra: Record<string, unknown> = {}) => ({
  update_id: 1,
  callback_query: {
    id: "cb1",
    data,
    message: { message_id: 7, caption: "Example caption", chat: { id: 1000001 } },
    ...extra,
  },
});

describe("handleTelegramUpdate", () => {
  it("sets the Payment to paid", async () => {
    const { storage, deps, calls, paymentId } = await setup();
    await handleTelegramUpdate(deps, press(`pay:${paymentId}:paid`));
    expect((await storage.listPayments(FAMILY_ID))[0]?.status).toBe("paid");
    expect(calls.map((call) => call.method)).toEqual(["answerCallbackQuery", "editMessageCaption"]);
    expect(calls[1]?.params).toMatchObject({ chat_id: "1000001", message_id: 7 });
    expect(String(calls[1]?.params.caption)).toContain("Example caption");
  });

  it("sets the Payment to skipped", async () => {
    const { storage, deps, paymentId } = await setup();
    await handleTelegramUpdate(deps, press(`pay:${paymentId}:skip`));
    expect((await storage.listPayments(FAMILY_ID))[0]?.status).toBe("skipped");
  });

  it("reads the webhook envelope", async () => {
    const { storage, deps, paymentId } = await setup();
    await handleTelegramUpdate(deps, { webhook: "telegram-update", request: { json: press(`pay:${paymentId}:paid`) } });
    expect((await storage.listPayments(FAMILY_ID))[0]?.status).toBe("paid");
  });

  it("logs a callback that is not a payment callback", async () => {
    const { deps, calls, logs } = await setup();
    await handleTelegramUpdate(deps, press("other:1"));
    expect(calls).toEqual([]);
    expect(logs).toHaveLength(1);
  });

  it("logs an update without callback_query", async () => {
    const { deps, calls, logs } = await setup();
    await handleTelegramUpdate(deps, { update_id: 2, message: { text: "hello" } });
    expect(calls).toEqual([]);
    expect(logs).toHaveLength(1);
  });

  it("logs input that is not an object", async () => {
    const { deps, logs } = await setup();
    await handleTelegramUpdate(deps, "text");
    await handleTelegramUpdate(deps, { request: null });
    expect(logs).toHaveLength(2);
  });

  it("changes nothing for a payment callback without a message", async () => {
    const { storage, deps, calls, logs, paymentId } = await setup();
    await handleTelegramUpdate(deps, { update_id: 3, callback_query: { id: "cb2", data: `pay:${paymentId}:paid` } });
    expect((await storage.listPayments(FAMILY_ID))[0]?.status).toBe("pending");
    expect(calls).toEqual([]);
    expect(logs).toHaveLength(1);
  });

  it("changes nothing when the message has no valid chat", async () => {
    const { storage, deps, logs, paymentId } = await setup();
    const update = press(`pay:${paymentId}:paid`, { message: { message_id: 7, chat: {} } });
    await handleTelegramUpdate(deps, update);
    expect((await storage.listPayments(FAMILY_ID))[0]?.status).toBe("pending");
    expect(logs).toHaveLength(1);
  });

  it("works without a caption", async () => {
    const { deps, calls, paymentId } = await setup();
    await handleTelegramUpdate(deps, press(`pay:${paymentId}:paid`, { message: { message_id: 7, chat: { id: 1000001 } } }));
    expect(calls[1]?.params.caption).toBeTypeOf("string");
  });
});

// The whole loop of #348: the librus-watch webhook router forwards the press to this handler. The Payment is
// derived from a saved ledger: there is no Fee row, and reminders are off.
const DECISIONS = [["paid", "paid"], ["skip", "skipped"]] as const;
const OTHER_RECIPIENT = "1000002";
const STRANGER = "2000009";

async function derivedSetup(service: string) {
  const fixture = UNPAID_LEDGER_FIXTURES[service]!;
  const base = ledgerConfig([account(fixture.accountId, fixture.snapshot.service as Account["service"])]);
  const withOther: Config = {
    ...base,
    recipients: [...base.recipients, { id: "r2", family_id: FAMILY_ID, telegram_chat_id: OTHER_RECIPIENT, language: "en", child_ids: [] }],
  };
  const storage = createMemoryStorage({ configs: [withOther], now: () => NOW });
  await seedLedger(storage, { accountId: fixture.accountId, snapshot: fixture.snapshot });
  const runtime = fakeRuntime({ now: NOW });
  const ledger = await prepareLedgerPass({ runtime, storage, familyId: FAMILY_ID, remindersEnabled: false, journalPrimary: true, fallback: createConfigFeeSource() });
  const messenger = { send: async () => Promise.reject(new Error("send with reminders off")) };
  const failures = await runPaymentsWatch({
    runtime, storage, messenger, familyId: FAMILY_ID, source: ledger.source, derivedFees: ledger.derivedFees, journalPrimary: true, remindersEnabled: false,
  });
  expect(failures).toEqual([]);
  const fees = await listEffectiveFees(storage, FAMILY_ID, { journalPrimary: true, now: NOW });
  const paymentId = (await loadDashboardPayments(storage, FAMILY_ID, fees, true)).find((payment) => payment.amount === fixture.amount)!.id;
  const calls: string[] = [];
  const logs: string[] = [];
  const deps: UpdateDeps = {
    callback: { familyId: FAMILY_ID, storage, journalPrimary: true, client: { call: async (method) => void calls.push(method) } },
    log: (message) => logs.push(message),
  };
  const webhook = { forwardPayment: (update: unknown) => handleTelegramUpdate(deps, update), log: (message: string) => logs.push(message) };
  const send = (update: unknown) => handleTelegramWebhook(webhook, { webhook: { name: "telegram" }, request: { json: update } });
  const heads = (): Promise<JournalEvent[]> => storage.listHeads(FAMILY_ID, { kinds: ["payment"] });
  const events = (): Promise<JournalEvent[]> => storage.listEvents(FAMILY_ID, { kinds: ["payment"] });
  return { send, heads, events, calls, logs, paymentId, fixture };
}

describe("the actions of the payment buttons", () => {
  it("are exactly the actions that this test presses with an unauthorized chat", () => {
    const source = readFileSync(new URL("./notifier.ts", import.meta.url), "utf8");
    const actions = [...source.matchAll(/callback_data: `pay:\$\{payment\.id\}:(\w+)`/g)].map((match) => match[1]);
    expect(actions.sort()).toEqual(DECISIONS.map(([action]) => action).sort());
  });
});

const buttonPress = (paymentId: string, action: string, chatId: number) =>
  press(`pay:${paymentId}:${action}`, { message: { message_id: 7, caption: "Example caption", chat: { id: chatId } } });

describe.each(LEDGER_SERVICES.map((service) => [service]))("%s payment with no Fee row, through the librus-watch webhook", (service) => {
  it.each(DECISIONS)("stores %s once, and a second press changes nothing", async (action, status) => {
    const { send, heads, events, calls, paymentId } = await derivedSetup(service);
    expect((await heads()).map((head) => head.payload.status)).toEqual(["pending"]);
    await send(buttonPress(paymentId, action, 1000001));
    expect((await heads()).map((head) => head.payload)).toEqual([expect.objectContaining({ status, decidedBy: "1000001", confirmationSource: "parent_telegram" })]);
    const stored = await events();
    await send(buttonPress(paymentId, action, 1000001));
    await send(buttonPress(paymentId, action === "paid" ? "skip" : "paid", 1000001));
    expect(await events()).toEqual(stored);
    expect(calls.slice(0, 2)).toEqual(["answerCallbackQuery", "editMessageCaption"]);
  });

  it.each(DECISIONS)("rejects %s from a chat that is not a Recipient of the Child", async (action) => {
    const { send, events, calls, paymentId } = await derivedSetup(service);
    const before = await events();
    for (const chat of [Number(OTHER_RECIPIENT), Number(STRANGER)]) await send(buttonPress(paymentId, action, chat));
    expect(await events()).toEqual(before);
    expect(calls).toEqual(["answerCallbackQuery", "answerCallbackQuery"]);
  });

  it("leaves a non-payment update in librus-watch: no decision, no Telegram call", async () => {
    const { send, events, calls, logs } = await derivedSetup(service);
    const before = await events();
    await send({ update_id: 9, message: { text: "hello", chat: { id: 1000001 } } });
    expect(await events()).toEqual(before);
    expect(calls).toEqual([]);
    expect(logs).toEqual(["Update ignored: it is not a payment callback."]);
  });
});
