/**
 * Configurable due day for ledger charges (#381). A rule names a ledger Service and a due day. Invented data only.
 * The ledger charge is dated the 1st, the rule says the 15th.
 */
import { derivedFeeId, paymentsFromJournalHeads, type JournalEvent, type MemoryStorage } from "@automations/librus-data";
import { fakeRuntime } from "@automations/shared";
import { describe, expect, it, vi } from "vitest";
import { handleDashboard, tokenDigest, type DashboardDeps } from "./dashboard.ts";
import { qualifiesForDebtAlert } from "./debt-alert.ts";
import { dueDayRulesExport, loadDueDayRules, saveDueDayRules, DUE_DAY_RULES_KEY, type DueDayRule } from "./due-day-rules.ts";
import { listEffectiveFees } from "./effective-fees.ts";
import { createConfigFeeSource } from "./fee-source.ts";
import { prepareLedgerPass } from "./ledger-pass.ts";
import { createTelegramNotifier, type TelegramClient } from "./notifier.ts";
import { paymentQrExport } from "./payment-qr-export.ts";
import { runPaymentsWatch } from "./run.ts";
import { storedPaymentsExport } from "./stored-payments.ts";
import { ACCOUNT_ACTIVENOW, account, entry, FAMILY_ID, hoursBefore, memoryWith, seedLedger, snapshot } from "./test-fixtures/ledger.ts";

vi.mock("kody:runtime", () => ({ packageContext: undefined, packageStorage: () => undefined }));

const DAY2 = new Date("2026-12-02T08:00:00Z");
const DAY16 = new Date("2026-12-16T08:00:00Z");
const RULES: DueDayRule[] = [{ service: "activenow", dueDay: 15 }];
const FEE_ID = derivedFeeId(ACCOUNT_ACTIVENOW, "Group Fee");

function memoryPackageStorage(initial?: unknown) {
  const data = new Map<string, unknown>();
  if (initial !== undefined) data.set(DUE_DAY_RULES_KEY, initial);
  return { data, get: async (key: string) => data.get(key), set: async (key: string, value: string) => void data.set(key, value) };
}

/** An ActiveNow ledger with one charge on the 1st of December, read one hour before `now`. */
async function ledger(now: Date, readAt: string = hoursBefore(1, now)): Promise<MemoryStorage> {
  const storage = memoryWith([account(ACCOUNT_ACTIVENOW, "activenow")]);
  await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, readAt, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-01", "Group Fee", 12000)] }) });
  return storage;
}

interface PassOptions {
  now: Date;
  rules?: readonly DueDayRule[];
  debtAlertsEnabled?: boolean;
}

/** One scheduled pass with a fake Telegram client. Reminders stay off. */
async function pass(storage: MemoryStorage, options: PassOptions) {
  const calls: { method: string; params: Record<string, unknown> }[] = [];
  const client: TelegramClient = { call: async (method, params) => (calls.push({ method, params }), { message_id: 1 }) };
  const runtime = fakeRuntime({ now: options.now });
  const dueDayRules = options.rules ?? [];
  const prepared = await prepareLedgerPass({ runtime, storage, familyId: FAMILY_ID, remindersEnabled: false, journalPrimary: true, fallback: createConfigFeeSource(), dueDayRules });
  const failures = await runPaymentsWatch({
    runtime, storage, familyId: FAMILY_ID, source: prepared.source, derivedFees: prepared.derivedFees, journalPrimary: true, dueDayRules,
    remindersEnabled: false, debtAlertsEnabled: options.debtAlertsEnabled ?? false, sendQr: false,
    freshAccountIds: new Set(prepared.states.filter((state) => state.fresh).map((state) => state.account.id)),
    notifier: options.debtAlertsEnabled ? createTelegramNotifier(client) : undefined,
    messenger: { send: async () => undefined },
  });
  return { calls, failures, prepared };
}

const heads = (storage: MemoryStorage): Promise<JournalEvent[]> => storage.listHeads(FAMILY_ID, { kinds: ["payment"] });

describe("the rules in the package storage", () => {
  it("saves, reads and lists the rules", async () => {
    const store = memoryPackageStorage();
    expect(await saveDueDayRules(store, { rules: [{ service: "activenow", dueDay: 15 }, { service: "edusky", dueDay: 5 }] })).toEqual({
      rules: [{ service: "activenow", dueDay: 15 }, { service: "edusky", dueDay: 5 }],
    });
    expect(await loadDueDayRules(store)).toEqual([{ service: "activenow", dueDay: 15 }, { service: "edusky", dueDay: 5 }]);
    expect(await dueDayRulesExport(store)).toEqual({ rules: [{ service: "activenow", dueDay: 15 }, { service: "edusky", dueDay: 5 }], invalidServices: [] });
  });

  it("replaces the rules, and an empty list removes them", async () => {
    const store = memoryPackageStorage();
    await saveDueDayRules(store, { rules: [{ service: "activenow", dueDay: 15 }] });
    await saveDueDayRules(store, { rules: [] });
    expect(await loadDueDayRules(store)).toEqual([]);
  });

  it.each([
    ["a day of 0", { service: "activenow", dueDay: 0 }],
    ["a day of 29", { service: "activenow", dueDay: 29 }],
    ["a day that is not a whole number", { service: "activenow", dueDay: 1.5 }],
    ["a day that is a text", { service: "activenow", dueDay: "15" }],
    ["an unknown Service", { service: "librus", dueDay: 15 }],
    ["an empty Service", { service: "", dueDay: 15 }],
    ["an unknown key", { service: "activenow", dueDay: 15, account: "x" }],
  ])("rejects %s and saves nothing", async (_name, rule) => {
    const store = memoryPackageStorage();
    await expect(saveDueDayRules(store, { rules: [{ service: "edusky", dueDay: 3 }, rule] })).rejects.toThrow();
    expect(store.data.size).toBe(0);
  });

  it("rejects a Service that is in the list twice, a list that is not a list, and an unknown input key", async () => {
    const store = memoryPackageStorage();
    await expect(saveDueDayRules(store, { rules: [{ service: "activenow", dueDay: 2 }, { service: "activenow", dueDay: 3 }] })).rejects.toThrow(/more than once/);
    await expect(saveDueDayRules(store, { rules: "x" })).rejects.toThrow();
    await expect(saveDueDayRules(store, { rules: [], extra: 1 })).rejects.toThrow();
    expect(store.data.size).toBe(0);
  });

  it("does not use a stored rule that fails the checks, and lists its Service", async () => {
    const store = memoryPackageStorage(JSON.stringify([{ service: "activenow", dueDay: 40 }, { service: "edusky", dueDay: 6 }]));
    expect(await loadDueDayRules(store)).toEqual([{ service: "edusky", dueDay: 6 }]);
    expect((await dueDayRulesExport(store)).invalidServices).toEqual(["activenow"]);
  });

  it("gives no rule for a missing or broken value", async () => {
    expect(await loadDueDayRules(memoryPackageStorage())).toEqual([]);
    expect(await loadDueDayRules(memoryPackageStorage("{not json"))).toEqual([]);
  });
});

describe("the derived Fee and the scheduled pass", () => {
  it("gives due day 15 for a charge of the 1st, and no debt alert on day 2", async () => {
    const storage = await ledger(DAY2);
    const { calls, failures, prepared } = await pass(storage, { now: DAY2, rules: RULES, debtAlertsEnabled: true });
    expect(failures).toEqual([]);
    expect(prepared.derivedFees[0]).toMatchObject({ id: FEE_ID, dueDay: 15, notifyDay: 8, reminderDay: 15 });
    expect(calls).toEqual([]);
  });

  it("keeps the charge day without a rule: the Payment is overdue on day 2 and gets a debt alert", async () => {
    const storage = await ledger(DAY2);
    const { calls, prepared } = await pass(storage, { now: DAY2, debtAlertsEnabled: true });
    expect(prepared.derivedFees[0]).toMatchObject({ dueDay: 1 });
    expect(calls).toHaveLength(1);
  });

  it("changes only the due day of a stored pending Payment, and keeps the status", async () => {
    const storage = await ledger(DAY16);
    await pass(storage, { now: DAY2 });
    const [before] = await heads(storage);
    expect(before?.payload).toMatchObject({ status: "pending", dueDay: 1 });
    await pass(storage, { now: DAY16, rules: RULES });
    const [after] = await heads(storage);
    expect(after).toMatchObject({ eventType: "PaymentChanged", day: "2026-12-15", seq: 2 });
    expect(after?.payload).toMatchObject({ status: "pending", dueDay: 15, amount: 12000 });
  });

  it("sends a debt alert on day 16, after the due day of the rule", async () => {
    const storage = await ledger(DAY16);
    const { calls } = await pass(storage, { now: DAY16, rules: RULES, debtAlertsEnabled: true });
    expect(calls).toHaveLength(1);
    expect(String(calls[0]?.params.text)).toContain("2026-12-15");
  });
});

/** A stored pending head of the charge, with the stored due day 1. */
async function withStoredPayment(now: Date, status: "pending" | "paid" = "pending"): Promise<MemoryStorage> {
  const storage = await ledger(now);
  await pass(storage, { now: DAY2 });
  if (status === "paid") {
    const [head] = await heads(storage);
    await storage.appendEvents([{ ...head!, seq: head!.seq + 1, eventType: "PaymentPaid", payload: { ...head!.payload, status: "paid", decidedAt: DAY2.toISOString(), decidedBy: "parent" }, contentHash: "paid" }]);
  }
  return storage;
}

describe("a stored Payment is read with the rule", () => {
  it("./stored-payments gives due day 15 for a pending Payment with a stored due day 1", async () => {
    const storage = await withStoredPayment(DAY2);
    const deps = { storage, familyId: FAMILY_ID, runtime: fakeRuntime({ now: DAY2 }), dueDayRules: RULES };
    const out = await storedPaymentsExport(deps, { month: "2026-12" });
    expect(out.payments).toHaveLength(1);
    expect(out.payments[0]).toMatchObject({ status: "pending", dueDay: 15, month: "2026-12" });
  });

  it("./stored-payments keeps the stored due day of a paid Payment, and without a rule", async () => {
    const paid = await withStoredPayment(DAY2, "paid");
    const out = await storedPaymentsExport({ storage: paid, familyId: FAMILY_ID, runtime: fakeRuntime({ now: DAY2 }), dueDayRules: RULES });
    expect(out.payments[0]).toMatchObject({ status: "paid", dueDay: 1 });
    const pending = await withStoredPayment(DAY2);
    const plain = await storedPaymentsExport({ storage: pending, familyId: FAMILY_ID, runtime: fakeRuntime({ now: DAY2 }) });
    expect(plain.payments[0]).toMatchObject({ dueDay: 1 });
  });

  it("./stored-payments reads the rule of a Payment whose ledger is stale", async () => {
    const storage = await withStoredPayment(DAY2);
    const later = new Date("2026-12-09T08:00:00Z");
    const out = await storedPaymentsExport({ storage, familyId: FAMILY_ID, runtime: fakeRuntime({ now: later }), dueDayRules: RULES });
    expect(out.payments[0]).toMatchObject({ dueDay: 15 });
  });

  it("./stored-payments reads no ledger without a rule", async () => {
    const storage = await withStoredPayment(DAY2);
    const spy = vi.spyOn(storage, "listHeads");
    await storedPaymentsExport({ storage, familyId: FAMILY_ID, runtime: fakeRuntime({ now: DAY2 }) });
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("./payment-qr gives a dueDate on day 15 for the pending Payment", async () => {
    const storage = await withStoredPayment(DAY2);
    const out = await paymentQrExport({ storage, familyId: FAMILY_ID, runtime: fakeRuntime({ now: DAY2 }), dueDayRules: RULES });
    expect(out.payments[0]).toMatchObject({ month: "2026-12", dueDate: "2026-12-15", status: "pending" });
    const plain = await paymentQrExport({ storage, familyId: FAMILY_ID, runtime: fakeRuntime({ now: DAY2 }) });
    expect(plain.payments[0]?.dueDate).toBe("2026-12-01");
  });

  it("the effective Fee has due day 15, also when the ledger is stale, and the Payment is not overdue", async () => {
    const storage = await withStoredPayment(DAY2);
    const [head] = await heads(storage);
    for (const now of [DAY2, new Date("2026-12-09T08:00:00Z")]) {
      const fees = await listEffectiveFees(storage, FAMILY_ID, { journalPrimary: true, now, dueDayRules: RULES });
      const fee = fees.find((item) => item.id === FEE_ID)!;
      expect(fee).toMatchObject({ dueDay: 15, notifyDay: 8, reminderDay: 15 });
      const [payment] = paymentsFromJournalHeads([head!], fees, FAMILY_ID, []);
      expect(qualifiesForDebtAlert(payment!, fee, { today: "2026-12-09", freshAccountIds: new Set([ACCOUNT_ACTIVENOW]) })).toBe(false);
    }
    const plain = await listEffectiveFees(storage, FAMILY_ID, { journalPrimary: true, now: DAY2 });
    expect(plain.find((item) => item.id === FEE_ID)?.dueDay).toBe(1);
  });

  it("the Dashboard shows due date 15 for a pending Payment and the stored day for a paid one", async () => {
    for (const [status, dueDate] of [["pending", "2026-12-15"], ["paid", "2026-12-01"]] as const) {
      const storage = await withStoredPayment(DAY2, status);
      const deps: DashboardDeps = {
        storage, familyId: FAMILY_ID, now: () => DAY2, readJournal: true, journalPrimary: true, dueDayRules: RULES,
        allowlist: [{ user: "adult-one", tokenDigest: await tokenDigest("example-token-one") }],
      };
      const login = new Request("https://example.test/login", {
        method: "POST", body: "user=adult-one&token=example-token-one", headers: { "content-type": "application/x-www-form-urlencoded" },
      });
      const cookie = ((await handleDashboard(login, deps, "")).headers.get("set-cookie") ?? "").split(";")[0] ?? "";
      const body = await (await handleDashboard(new Request("https://example.test/", { headers: { cookie } }), deps, "")).text();
      expect(body).toContain(`<td>${dueDate}</td>`);
    }
  });
});
