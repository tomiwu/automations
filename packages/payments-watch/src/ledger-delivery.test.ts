import { describe, expect, it } from "vitest";
import { fakeRuntime } from "@automations/shared";
import { createTelegramNotifier, type Notifier, type PaymentNotice, type TelegramClient } from "./notifier.ts";
import { createConfigFeeSource } from "./fee-source.ts";
import { prepareLedgerPass } from "./ledger-pass.ts";
import { runPaymentsWatch } from "./run.ts";
import {
  ACCOUNT_ACTIVENOW,
  account,
  entry,
  FAMILY_ID,
  hoursBefore,
  memoryWith,
  NOW,
  NRB,
  realFee,
  seedLedger,
  snapshot,
} from "./test-fixtures/ledger.ts";
import type { LedgerTransfer } from "@automations/librus-data";

const activenow = account(ACCOUNT_ACTIVENOW, "activenow");

interface Call {
  notice: PaymentNotice;
  qr: boolean;
}

async function deliver(options: { transfer?: LedgerTransfer; sendQr?: boolean; fees?: ReturnType<typeof realFee>[]; readAt?: string; entries?: ReturnType<typeof entry>[] }) {
  const storage = memoryWith([activenow], options.fees ?? []);
  await seedLedger(storage, {
    accountId: ACCOUNT_ACTIVENOW,
    readAt: options.readAt ?? hoursBefore(1),
    snapshot: snapshot(ACCOUNT_ACTIVENOW, { transfer: options.transfer, entries: options.entries ?? [entry("2026-12-15", "Dance", 12000)] }),
  });
  const runtime = fakeRuntime({ now: NOW });
  const calls: Call[] = [];
  const notifier: Notifier = { sendPayment: async (_recipient, notice, qr) => void calls.push({ notice, qr: qr !== null }) };
  const pass = await prepareLedgerPass({ runtime, storage, familyId: FAMILY_ID, remindersEnabled: true, journalPrimary: true, fallback: createConfigFeeSource() });
  const failures = await runPaymentsWatch({
    remindersEnabled: true,
    runtime,
    storage,
    familyId: FAMILY_ID,
    source: pass.source,
    derivedFees: pass.derivedFees,
    journalPrimary: true,
    notifier,
    sendQr: options.sendQr ?? true,
    messenger: { send: async () => undefined },
  });
  return { calls, failures, storage };
}

describe("delivery of a Payment from a saved ledger", () => {
  it("sends a QR for a valid NRB that is not payuOnly", async () => {
    const { calls, failures } = await deliver({ transfer: { account: NRB, recipientName: "Example Recipient" } });
    expect(failures).toEqual([]);
    expect(calls.map((call) => call.qr)).toEqual([true]);
  });

  it("records the first Notification in the Journal", async () => {
    const { storage } = await deliver({ transfer: { account: NRB, recipientName: "Example Recipient" } });
    const [head] = await storage.listHeads(FAMILY_ID, { kinds: ["payment"] });
    expect(head?.payload.notifiedAt).toEqual(expect.any(String));
  });

  it("sends text with the panel link and no QR for a payuOnly organizer, even with a valid NRB", async () => {
    const { calls } = await deliver({ transfer: { account: NRB, payuOnly: true, paymentUrl: "https://organizer.example.org/pay" } });
    expect(calls.map((call) => call.qr)).toEqual([false]);
    expect(calls[0]?.notice.fee.paymentUrl).toBe("https://organizer.example.org/pay");
  });

  it("sends text and does not throw for a missing or an invalid NRB", async () => {
    for (const transfer of [undefined, { account: "" }, { account: "12345678901234567890123456" }]) {
      const { calls, failures } = await deliver({ transfer });
      expect(failures).toEqual([]);
      expect(calls.map((call) => call.qr)).toEqual([false]);
    }
  });

  it("sends text when QR photos are off", async () => {
    const { calls } = await deliver({ transfer: { account: NRB }, sendQr: false });
    expect(calls.map((call) => call.qr)).toEqual([false]);
  });

  it("sends text for a real Fee whose ledger is not fresh any more at delivery time", async () => {
    const fee = realFee({ accountId: ACCOUNT_ACTIVENOW, title: "Dance", amounts: {} });
    const storage = memoryWith([activenow], [fee]);
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-15", "Dance", 12000)] }), readAt: hoursBefore(1) });
    const runtime = fakeRuntime({ now: NOW });
    const calls: Call[] = [];
    const notifier: Notifier = { sendPayment: async (_r, notice, qr) => void calls.push({ notice, qr: qr !== null }) };
    const pass = await prepareLedgerPass({ runtime, storage, familyId: FAMILY_ID, remindersEnabled: false, journalPrimary: true, fallback: createConfigFeeSource() });
    // Make the engine queue the Payment now, then let the ledger become stale before the delivery.
    const { runPayments } = await import("./engine.ts");
    await runPayments({ remindersEnabled: true, familyId: FAMILY_ID, storage, source: pass.source, now: NOW, journalPrimary: true });
    const { deliverPaymentPhotos } = await import("./payment-delivery.ts");
    await deliverPaymentPhotos({ storage, familyId: FAMILY_ID, notifier, journalPrimary: true, now: () => new Date("2026-12-12T08:00:00Z") });
    expect(calls.map((call) => call.qr)).toEqual([false]);
  });
});

describe("Telegram notifier without a QR", () => {
  it("sends a message with Paid and Skip and the panel link", async () => {
    const sent: { method: string; params: Record<string, unknown> }[] = [];
    const client: TelegramClient = { call: async (method, params) => (sent.push({ method, params }), { message_id: 7 }) };
    const { calls } = await deliver({ transfer: { payuOnly: true, paymentUrl: "https://organizer.example.org/pay" } });
    const id = await createTelegramNotifier(client).sendPayment(
      { id: "r", family_id: FAMILY_ID, telegram_chat_id: "1000001", language: "en", child_ids: [] },
      calls[0]!.notice,
      null,
    );
    expect(id).toBe(7);
    expect(sent[0]?.method).toBe("sendMessage");
    expect(String(sent[0]?.params.text)).toContain("https://organizer.example.org/pay");
    expect(JSON.stringify(sent[0]?.params.reply_markup)).toContain("paid");
  });

  it("leaves the link out when the Fee has none", async () => {
    const sent: Record<string, unknown>[] = [];
    const client: TelegramClient = { call: async (_m, params) => void sent.push(params) };
    const { calls } = await deliver({ transfer: {} });
    await createTelegramNotifier(client).sendPayment({ id: "r", family_id: FAMILY_ID, telegram_chat_id: "1000001", language: "pl", child_ids: [] }, calls[0]!.notice, null);
    expect(String(sent[0]?.text)).not.toContain("http");
  });
});
