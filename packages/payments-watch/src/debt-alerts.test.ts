/**
 * Debt alerts (#361): with `debtAlertsEnabled` on and `remindersEnabled` off, a Payment that is a debt or overdue gets one
 * Telegram text with Paid and Skip, at most once a day. Invented data only. Run with `DEBT_ALERT_DEMO=1` to write the fake
 * Telegram calls of the main cases to `/tmp/debt-alerts.json`.
 */
import { writeFileSync } from "node:fs";
import { paymentsFromJournalHeads, type Fee, type LedgerCheck, type MemoryStorage } from "@automations/librus-data";
import { fakeRuntime, type Account } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { decidePayment } from "./decision.ts";
import { listEffectiveFees } from "./effective-fees.ts";
import { createConfigFeeSource } from "./fee-source.ts";
import { prepareLedgerPass } from "./ledger-pass.ts";
import { createTelegramNotifier, type TelegramClient } from "./notifier.ts";
import { runPaymentsWatch } from "./run.ts";
import {
  ACCOUNT_ACTIVENOW,
  ACCOUNT_MONDO,
  account,
  entry,
  FAMILY_ID,
  hoursBefore,
  memoryWith,
  NOW,
  realFee,
  seedLedger,
  snapshot,
} from "./test-fixtures/ledger.ts";

const activenow = account(ACCOUNT_ACTIVENOW, "activenow");
const mondo = account(ACCOUNT_MONDO, "mondo");
const DAY = 24 * 3_600_000;

interface Flags {
  remindersEnabled: boolean;
  debtAlertsEnabled: boolean;
}

interface Call {
  method: string;
  params: Record<string, unknown>;
}

/** One scheduled pass with a fake Telegram client. Returns the Telegram calls and the failures. */
async function scheduledPass(storage: MemoryStorage, flags: Partial<Flags>, now: Date = NOW) {
  const calls: Call[] = [];
  const client: TelegramClient = { call: async (method, params) => (calls.push({ method, params }), { message_id: 1 }) };
  const runtime = fakeRuntime({ now });
  const remindersEnabled = flags.remindersEnabled ?? false;
  const ledger = await prepareLedgerPass({ runtime, storage, familyId: FAMILY_ID, remindersEnabled, journalPrimary: true, fallback: createConfigFeeSource() });
  const failures = await runPaymentsWatch({
    ...flags,
    remindersEnabled,
    runtime,
    storage,
    familyId: FAMILY_ID,
    source: ledger.source,
    derivedFees: ledger.derivedFees,
    freshAccountIds: new Set(ledger.states.filter((state) => state.fresh).map((state) => state.account.id)),
    journalPrimary: true,
    notifier: remindersEnabled || flags.debtAlertsEnabled ? createTelegramNotifier(client) : undefined,
    sendQr: false,
    messenger: { send: async (chatId, text) => void calls.push({ method: "messenger", params: { chatId, text } }) },
  });
  return { calls, failures };
}

const debtCalls = (calls: readonly Call[]): Call[] => calls.filter((call) => /^(Debt alert|Alert o zaległości)/.test(String(call.params.text)));

interface Kind {
  name: string;
  accounts: Account[];
  fees?: Fee[];
  snapshot?: ReturnType<typeof snapshot>;
  /** The Payment is decided before the main pass. */
  decision?: "paid" | "skipped";
  readAt?: string;
  /** True when a debt alert is right with `debtAlertsEnabled` on and `remindersEnabled` off. */
  alert: boolean;
}

const mondoDebt = snapshot(ACCOUNT_MONDO, { service: "mondo", balance: -15000 });
const dated = (date: string) => snapshot(ACCOUNT_ACTIVENOW, { entries: [entry(date, "Dance", 12000)] });

const KINDS: Kind[] = [
  { name: "balance debt with no due date", accounts: [mondo], snapshot: mondoDebt, alert: true },
  { name: "overdue with a due date", accounts: [activenow], snapshot: dated("2026-12-05"), alert: true },
  { name: "due today", accounts: [activenow], snapshot: dated("2026-12-10"), alert: false },
  { name: "upcoming", accounts: [activenow], snapshot: dated("2026-12-15"), alert: false },
  { name: "of a future month", accounts: [activenow], snapshot: dated("2027-01-05"), alert: false },
  { name: "paid", accounts: [mondo], snapshot: mondoDebt, decision: "paid", alert: false },
  { name: "skipped", accounts: [mondo], snapshot: mondoDebt, decision: "skipped", alert: false },
  { name: "with a stale ledger", accounts: [mondo], snapshot: mondoDebt, readAt: hoursBefore(30), alert: false },
  {
    name: "of a Fee row with no Account",
    accounts: [],
    fees: [realFee({ accountId: null, dueDay: 5, notifyDay: 1, amounts: { "2026-12": 12000 } })],
    alert: false,
  },
];

async function decide(storage: MemoryStorage, decision: "paid" | "skipped"): Promise<void> {
  const heads = await storage.listHeads(FAMILY_ID, { kinds: ["payment"] });
  const fees = await listEffectiveFees(storage, FAMILY_ID, { journalPrimary: true, heads, now: NOW });
  const [payment] = paymentsFromJournalHeads(heads, fees, FAMILY_ID, []);
  const fee = fees.find((item) => item.id === payment!.feeId)!;
  const changed = await decidePayment({ storage, familyId: FAMILY_ID, payment: payment!, fee, decision, decidedBy: "parent", confirmationSource: "parent_telegram", at: NOW, journalPrimary: true });
  expect(changed).toBe(true);
}

/** Stores the Payments while all notifications are off, decides the Payment when the kind says so. */
async function prepare(kind: Kind): Promise<MemoryStorage> {
  const storage = memoryWith(kind.accounts, kind.fees ?? []);
  if (kind.snapshot) {
    await seedLedger(storage, { accountId: kind.snapshot.accountId, snapshot: kind.snapshot, readAt: kind.readAt ?? hoursBefore(1) });
  }
  if (kind.decision) {
    await scheduledPass(storage, {});
    await decide(storage, kind.decision);
  }
  return storage;
}

const COMBINATIONS: Flags[] = [
  { remindersEnabled: false, debtAlertsEnabled: false },
  { remindersEnabled: false, debtAlertsEnabled: true },
  { remindersEnabled: true, debtAlertsEnabled: false },
  { remindersEnabled: true, debtAlertsEnabled: true },
];

describe("debt alerts: flags and Payment kinds", () => {
  for (const flags of COMBINATIONS) {
    for (const kind of KINDS) {
      const expected = kind.alert && flags.debtAlertsEnabled && !flags.remindersEnabled ? 1 : 0;
      it(`remindersEnabled=${flags.remindersEnabled} debtAlertsEnabled=${flags.debtAlertsEnabled}: ${kind.name} gives ${expected} debt alert`, async () => {
        const storage = await prepare(kind);
        const { calls, failures } = await scheduledPass(storage, flags);
        expect(failures).toEqual([]);
        expect(debtCalls(calls)).toHaveLength(expected);
        if (!flags.remindersEnabled && !flags.debtAlertsEnabled) expect(calls).toEqual([]);
        if (!flags.remindersEnabled && flags.debtAlertsEnabled) expect(calls).toHaveLength(expected);
      });
    }
  }
});

describe("debt alert content", () => {
  it("sends a text with Paid and Skip for a balance debt with no due date whose stages are suppressed", async () => {
    const storage = await prepare(KINDS[0]!);
    const { calls } = await scheduledPass(storage, { debtAlertsEnabled: true });
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.method).toBe("sendMessage");
    expect(call?.params.chat_id).toBe("1000001");
    expect(call?.params.text).toContain("Child One");
    expect(call?.params.text).toContain("150.00");
    expect(call?.params.text).toContain("shows a debt");
    expect(call?.params.text).not.toMatch(/due 2026/);
    const buttons = JSON.stringify(call?.params.reply_markup);
    expect(buttons).toContain(":paid");
    expect(buttons).toContain(":skip");
    const [head] = await storage.listHeads(FAMILY_ID, { kinds: ["payment"] });
    expect(head?.payload.suppressed).toEqual(["notified"]);
    expect(head?.payload.notifiedAt ?? null).toBeNull();
  });

  it("names the due date of an overdue Payment", async () => {
    const { calls } = await scheduledPass(await prepare(KINDS[1]!), { debtAlertsEnabled: true });
    expect(String(calls[0]?.params.text)).toContain("2026-12-05");
  });

  it("uses the language of the Recipient", async () => {
    const storage = await prepare(KINDS[0]!);
    const config = await storage.loadConfig(FAMILY_ID);
    config.recipients[0]!.language = "pl";
    const { calls } = await scheduledPass(storage, { debtAlertsEnabled: true });
    expect(String(calls[0]?.params.text)).toMatch(/^Alert o zaległości/);
  });

  it("sends no photo", async () => {
    const { calls } = await scheduledPass(await prepare(KINDS[1]!), { debtAlertsEnabled: true });
    expect(calls.map((call) => call.method)).toEqual(["sendMessage"]);
  });
});

describe("debt alerts: at most one for a Payment and a Recipient in one day", () => {
  it("sends nothing in a second run on the same day", async () => {
    const storage = await prepare(KINDS[0]!);
    expect((await scheduledPass(storage, { debtAlertsEnabled: true })).calls).toHaveLength(1);
    expect((await scheduledPass(storage, { debtAlertsEnabled: true })).calls).toEqual([]);
  });

  it("sends nothing again on the same day when the balance changed", async () => {
    const storage = await prepare(KINDS[0]!);
    await scheduledPass(storage, { debtAlertsEnabled: true });
    await storage.appendEvents([
      { familyId: FAMILY_ID, childId: (await storage.listHeads(FAMILY_ID, { kinds: ["payment"] }))[0]!.childId, stream: `ledger:${ACCOUNT_MONDO}`, seq: 2, kind: "ledger", day: null, eventType: "LedgerChanged", payload: { ...snapshot(ACCOUNT_MONDO, { service: "mondo", balance: -18000 }) }, contentHash: "h2", source: "activities-watch" },
    ]);
    expect((await scheduledPass(storage, { debtAlertsEnabled: true })).calls).toEqual([]);
  });

  it("sends one more alert on a later day while the Payment still qualifies", async () => {
    const storage = await prepare(KINDS[0]!);
    await scheduledPass(storage, { debtAlertsEnabled: true });
    const next = new Date(NOW.getTime() + DAY);
    const check: LedgerCheck = { readAt: hoursBefore(1, next), outcome: "ok", entries: 0 };
    await storage.appendEvents([
      { familyId: FAMILY_ID, childId: (await storage.listHeads(FAMILY_ID, { kinds: ["payment"] }))[0]!.childId, stream: `check:activities-watch:ledger:${ACCOUNT_MONDO}`, seq: 2, kind: "check", day: null, eventType: "LedgerChecked", payload: { ...check }, contentHash: "h3", source: "activities-watch" },
    ]);
    expect((await scheduledPass(storage, { debtAlertsEnabled: true }, next)).calls).toHaveLength(1);
    expect((await scheduledPass(storage, { debtAlertsEnabled: true }, next)).calls).toEqual([]);
  });

  it("drops a queued alert at delivery when the Payment was paid in the meantime", async () => {
    const storage = await prepare(KINDS[0]!);
    const { runPayments } = await import("./engine.ts");
    const ledger = await prepareLedgerPass({ runtime: fakeRuntime({ now: NOW }), storage, familyId: FAMILY_ID, remindersEnabled: false, journalPrimary: true, fallback: createConfigFeeSource() });
    await runPayments({ debtAlertsEnabled: true, freshAccountIds: new Set([ACCOUNT_MONDO]), familyId: FAMILY_ID, storage, source: ledger.source, now: NOW, journalPrimary: true, derivedFees: ledger.derivedFees });
    expect(await storage.pendingNotifications(FAMILY_ID)).toHaveLength(1);
    await decide(storage, "paid");
    const { calls } = await scheduledPass(storage, { debtAlertsEnabled: true });
    expect(calls).toEqual([]);
    expect(await storage.pendingNotifications(FAMILY_ID)).toEqual([]);
  });
});

describe("debt alerts: delivery checks again", () => {
  it("drops a queued alert at delivery when the ledger is not fresh any more", async () => {
    const storage = await prepare(KINDS[0]!);
    const { runPayments } = await import("./engine.ts");
    const ledger = await prepareLedgerPass({ runtime: fakeRuntime({ now: NOW }), storage, familyId: FAMILY_ID, remindersEnabled: false, journalPrimary: true, fallback: createConfigFeeSource() });
    await runPayments({ debtAlertsEnabled: true, freshAccountIds: new Set([ACCOUNT_MONDO]), familyId: FAMILY_ID, storage, source: ledger.source, now: NOW, journalPrimary: true, derivedFees: ledger.derivedFees });
    const later = new Date(NOW.getTime() + 2 * DAY);
    expect((await scheduledPass(storage, { debtAlertsEnabled: true }, later)).calls).toEqual([]);
    expect(await storage.pendingNotifications(FAMILY_ID)).toEqual([]);
  });
});

describe("demo output", () => {
  it.runIf(process.env.DEBT_ALERT_DEMO === "1")("writes the fake Telegram calls to /tmp/debt-alerts.json", async () => {
    const result: Record<string, unknown> = {};
    for (const kind of [KINDS[0]!, KINDS[1]!, KINDS[2]!]) {
      const storage = await prepare(kind);
      result[kind.name] = (await scheduledPass(storage, { debtAlertsEnabled: true })).calls.map(({ method, params }) => ({ method, text: params.text, buttons: params.reply_markup }));
    }
    writeFileSync("/tmp/debt-alerts.json", `${JSON.stringify(result, null, 2)}\n`);
    expect(Object.keys(result)).toHaveLength(3);
  });
});

describe("debt alerts: failures and old entries", () => {
  async function queued(): Promise<MemoryStorage> {
    const storage = await prepare(KINDS[0]!);
    const { runPayments } = await import("./engine.ts");
    const ledger = await prepareLedgerPass({ runtime: fakeRuntime({ now: NOW }), storage, familyId: FAMILY_ID, remindersEnabled: false, journalPrimary: true, fallback: createConfigFeeSource() });
    await runPayments({ debtAlertsEnabled: true, freshAccountIds: new Set([ACCOUNT_MONDO]), familyId: FAMILY_ID, storage, source: ledger.source, now: NOW, journalPrimary: true, derivedFees: ledger.derivedFees });
    return storage;
  }

  it("keeps the entry and reports the failure when Telegram fails, then sends it in the next run", async () => {
    const storage = await queued();
    const failing = fakeRuntime({ now: NOW });
    const ledger = await prepareLedgerPass({ runtime: failing, storage, familyId: FAMILY_ID, remindersEnabled: false, journalPrimary: true, fallback: createConfigFeeSource() });
    const failures = await runPaymentsWatch({
      debtAlertsEnabled: true,
      runtime: failing,
      storage,
      familyId: FAMILY_ID,
      source: ledger.source,
      derivedFees: ledger.derivedFees,
      freshAccountIds: new Set([ACCOUNT_MONDO]),
      journalPrimary: true,
      notifier: { sendPayment: async () => Promise.reject(new Error("Telegram is down")) },
      messenger: { send: async () => undefined },
    });
    expect(failures).toEqual(["debt alerts: Telegram is down"]);
    expect(await storage.pendingNotifications(FAMILY_ID)).toHaveLength(1);
    expect((await scheduledPass(storage, { debtAlertsEnabled: true })).calls).toHaveLength(1);
    expect(await storage.pendingNotifications(FAMILY_ID)).toEqual([]);
  });

  it("sends only the entry of the latest day when older entries are still queued", async () => {
    const storage = await queued();
    const [old] = await storage.pendingNotifications(FAMILY_ID);
    await storage.enqueueNotification({ key: old!.key.replace("2026-12-10", "2026-12-09"), familyId: FAMILY_ID, chatId: old!.chatId, text: "Example" });
    const { calls } = await scheduledPass(storage, { debtAlertsEnabled: true });
    expect(calls).toHaveLength(1);
    expect(await storage.pendingNotifications(FAMILY_ID)).toEqual([]);
  });

  it("retires the other queued payment entries and keeps the debt alert", async () => {
    const storage = await queued();
    await storage.enqueueNotification({ key: "payment:p1:1000001", familyId: FAMILY_ID, chatId: "1000001", text: "Example" });
    const { calls } = await scheduledPass(storage, { debtAlertsEnabled: true });
    expect(debtCalls(calls)).toHaveLength(1);
    expect(calls).toHaveLength(1);
    expect(await storage.pendingNotifications(FAMILY_ID)).toEqual([]);
  });

  it("retires a queued debt alert without a send when reminders are turned on", async () => {
    const storage = await queued();
    const { calls } = await scheduledPass(storage, { remindersEnabled: true });
    expect(debtCalls(calls)).toEqual([]);
    expect(await storage.pendingNotifications(FAMILY_ID)).toEqual([]);
  });

  it("leaves the queue alone when there is no notifier", async () => {
    const storage = await queued();
    const runtime = fakeRuntime({ now: NOW });
    const failures = await runPaymentsWatch({ debtAlertsEnabled: true, runtime, storage, familyId: FAMILY_ID, source: createConfigFeeSource(), journalPrimary: true, messenger: { send: async () => undefined } });
    expect(failures).toEqual([]);
    expect(await storage.pendingNotifications(FAMILY_ID)).toHaveLength(1);
  });
});
