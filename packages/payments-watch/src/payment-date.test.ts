import { writeFileSync } from "node:fs";
import {
  coverageDate,
  createMemoryStorage,
  paymentPayload,
  paymentStream,
  planPaymentCancelled,
  planPaymentDecision,
  planPaymentDue,
  planPaymentOrganizer,
  planPaymentPaidOn,
  planPaymentReappeared,
  planPaymentSent,
  type Fee,
  type JournalEvent,
  type NewJournalEvent,
  type Payment,
} from "@automations/librus-data";
import { fakeRuntime } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { buildDashboard } from "./dashboard-data.ts";
import { handleDashboard, tokenDigest } from "./dashboard.ts";
import { decidePayment } from "./decision.ts";
import { runPayments } from "./engine.ts";
import { createConfigFeeSource } from "./fee-source.ts";
import { prepareLedgerPass } from "./ledger-pass.ts";
import { LEDGER_SERVICES } from "./ledger-view.ts";
import { PAYMENT_DATE_FIXTURES } from "./test-fixtures/payment-date.ts";
import {
  ACCOUNT_ACTIVENOW,
  ACCOUNT_MONDO,
  account,
  CHILD1,
  config,
  entry,
  FAMILY_ID,
  memoryWith,
  NOW,
  realFee,
  seedLedger,
  snapshot,
} from "./test-fixtures/ledger.ts";

const activenow = account(ACCOUNT_ACTIVENOW, "activenow");
const mondo = account(ACCOUNT_MONDO, "mondo");
type Storage = ReturnType<typeof memoryWith>;

async function pass(storage: Storage, now: Date = NOW) {
  const ledger = await prepareLedgerPass({
    runtime: fakeRuntime({ now }),
    storage,
    familyId: FAMILY_ID,
    remindersEnabled: false,
    journalPrimary: true,
    fallback: createConfigFeeSource(),
  });
  await runPayments({ familyId: FAMILY_ID, storage, source: ledger.source, now, journalPrimary: true, derivedFees: ledger.derivedFees });
  return ledger;
}

const heads = (storage: Storage) => storage.listHeads(FAMILY_ID, { kinds: ["payment"] });
const events = (storage: Storage) => storage.listEvents(FAMILY_ID, { kinds: ["payment"] });
const SEED_BASE = { familyId: FAMILY_ID, childId: CHILD1, day: null, contentHash: "h2", source: "activities-watch" };

describe("coverageDate", () => {
  const payment = (date: string, amount: number) => entry(date, "Payment", amount, "payment");
  const first = entry("2026-11-01", "A", 5000);
  const second = entry("2026-11-02", "B", 3000);
  const entries = [first, second, payment("2026-11-01", 3000), payment("2026-11-03", 2000), payment("2026-11-09", 3000)];

  it("gives the date of the payment that completes the charge", () => {
    expect(coverageDate(entries, [first])).toBe("2026-11-03");
  });

  it("gives the latest date when several payments complete one group", () => {
    expect(coverageDate(entries, [first, second])).toBe("2026-11-09");
  });

  it("gives null when the payments do not cover the group", () => {
    expect(coverageDate(entries.slice(0, 4), [first, second])).toBeNull();
  });

  it("gives null when a covering payment has no valid date", () => {
    expect(coverageDate([first, payment("", 5000)], [first])).toBeNull();
  });
});

describe("a payment that the organizer ledger shows", () => {
  it("stores the ledger payment date, the organizer source and the detection time", async () => {
    const storage = memoryWith([activenow]);
    const entries = [entry("2026-12-05", "Dance", 5000), entry("2026-12-06", "Payment", 5000, "payment")];
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries }) });
    await pass(storage);
    const [head] = await heads(storage);
    expect(head?.payload).toMatchObject({
      status: "paid",
      paidOn: "2026-12-06",
      confirmationSource: "organizer_ledger",
      decidedAt: NOW.toISOString(),
      decidedBy: "organizer:activenow",
    });
  });

  it("stores null for a Mondo balance", async () => {
    const storage = memoryWith([mondo]);
    await seedLedger(storage, { accountId: ACCOUNT_MONDO, snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo", balance: -5000 }) });
    await pass(storage);
    await storage.appendEvents([
      { ...SEED_BASE, seq: 2, stream: `ledger:${ACCOUNT_MONDO}`, kind: "ledger", eventType: "LedgerObserved", payload: { ...snapshot(ACCOUNT_MONDO, { service: "mondo", balance: 0 }) } },
      { ...SEED_BASE, seq: 2, stream: `check:activities-watch:ledger:${ACCOUNT_MONDO}`, kind: "check", eventType: "LedgerChecked", payload: { readAt: NOW.toISOString(), outcome: "ok", entries: 0 } },
    ]);
    await pass(storage);
    const [head] = await heads(storage);
    expect(head?.payload).toMatchObject({ status: "paid", paidOn: null, confirmationSource: "organizer_ledger" });
  });

  it("gives the date of the payment that completes a partial payment", async () => {
    const storage = memoryWith([activenow]);
    const entries = [entry("2026-12-05", "Dance", 5000), entry("2026-12-06", "Payment", 2000, "payment"), entry("2026-12-12", "Payment", 3000, "payment")];
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries }) });
    await pass(storage);
    expect((await heads(storage))[0]?.payload).toMatchObject({ status: "paid", paidOn: "2026-12-12" });
  });

  it("keeps the Payment pending while a partial payment does not cover it", async () => {
    const storage = memoryWith([activenow]);
    const entries = [entry("2026-12-05", "Dance", 5000), entry("2026-12-06", "Payment", 2000, "payment")];
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries }) });
    await pass(storage);
    const payload = (await heads(storage))[0]?.payload;
    expect(payload).toMatchObject({ status: "pending", amount: 5000 });
    expect(payload).not.toHaveProperty("paidOn");
  });
});

/** A real Fee for a parent decision, with one charge in each of the given months. */
function parentCase(months: readonly string[], paymentDates: Record<string, string>) {
  const fee = realFee({ accountId: ACCOUNT_ACTIVENOW, title: "Dance", dueDay: 5 });
  const storage = memoryWith([activenow], [fee]);
  const entries = months.flatMap((month) => [
    entry(`${month}-05`, "Dance", 5000),
    ...(paymentDates[month] ? [entry(paymentDates[month]!, "Payment", 5000, "payment")] : []),
  ]);
  return { fee, storage, entries };
}

async function decide(storage: Storage, fee: Fee, month: string, at: Date, source: "parent_dashboard" | "parent_telegram" = "parent_telegram") {
  const payment: Payment = { id: `p-${month}`, familyId: FAMILY_ID, feeId: fee.id, month, amount: 5000, amountSource: "page", status: "pending", notifiedAt: null, remindedAt: null, decidedAt: null, decidedBy: null, refundCheckAt: null, createdAt: at };
  return decidePayment({ storage, familyId: FAMILY_ID, payment, fee, decision: "paid", decidedBy: "1000001", confirmationSource: source, at, journalPrimary: true });
}

describe("a parent confirmation", () => {
  it("stores the source and a null payment date, not the click date", async () => {
    const { fee, storage } = parentCase(["2026-12"], {});
    const at = new Date("2026-12-04T10:00:00Z");
    expect(await decide(storage, fee, "2026-12", at, "parent_dashboard")).toBe(true);
    expect((await heads(storage))[0]?.payload).toMatchObject({ confirmationSource: "parent_dashboard", paidOn: null, decidedAt: at.toISOString() });
  });

  it("adds paidOn and organizerConfirmedAt when a fresh ledger shows the payment, and keeps the parent data", async () => {
    const { fee, storage, entries } = parentCase(["2026-12"], { "2026-12": "2026-12-03" });
    const clickedAt = new Date("2026-12-04T10:00:00Z");
    await decide(storage, fee, "2026-12", clickedAt);
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries }) });
    await pass(storage);
    const stream = paymentStream(CHILD1, fee.id, "2026-12");
    const list = (await events(storage)).filter((event) => event.stream === stream);
    expect(list.map((event) => [event.seq, event.eventType])).toEqual([[1, "PaymentDue"], [2, "PaymentPaid"], [3, "PaymentChanged"]]);
    expect(list[2]?.payload).toMatchObject({
      status: "paid",
      amount: 5000,
      paidOn: "2026-12-03",
      organizerConfirmedAt: NOW.toISOString(),
      confirmationSource: "parent_telegram",
      decidedAt: clickedAt.toISOString(),
      decidedBy: "1000001",
    });
    await pass(storage);
    expect((await events(storage)).filter((event) => event.stream === stream)).toHaveLength(3);
  });

  it("does this for an earlier month within 12 months and not for an older one", async () => {
    const months = ["2026-10", "2025-11"];
    const { fee, storage, entries } = parentCase(months, { "2026-10": "2026-10-04", "2025-11": "2025-11-04" });
    for (const month of months) await decide(storage, fee, month, new Date(`${month}-06T10:00:00Z`));
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries }) });
    await pass(storage);
    const byMonth = Object.fromEntries((await heads(storage)).map((head) => [head.payload.month, head.payload.paidOn]));
    expect(byMonth).toEqual({ "2026-10": "2026-10-04", "2025-11": null });
  });

  it("does nothing when the ledger shows no payment date", async () => {
    const { fee, storage, entries } = parentCase(["2026-12"], {});
    await decide(storage, fee, "2026-12", new Date("2026-12-04T10:00:00Z"));
    await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries }) });
    await pass(storage);
    expect(await events(storage)).toHaveLength(2);
  });
});

describe("an old event without the new fields", () => {
  const old = { status: "paid", amount: 5000, amountSource: "page", feeId: "f", month: "2026-12", decidedAt: NOW.toISOString(), decidedBy: "1000001" };
  const head = (payload: Record<string, unknown>): JournalEvent => ({
    familyId: FAMILY_ID, childId: CHILD1, stream: "payment:c:f:2026-12", seq: 2, kind: "payment", day: null,
    eventType: "PaymentPaid", payload, contentHash: "h", source: "payments-watch", recordedAt: NOW,
  });

  it("gets paidOn and organizerConfirmedAt once, with the legacy parent data kept", async () => {
    const event = await planPaymentPaidOn(head(old), "2026-12-03", NOW);
    expect(event?.payload).toMatchObject({ ...old, paidOn: "2026-12-03", organizerConfirmedAt: NOW.toISOString() });
    expect(event?.seq).toBe(3);
  });

  it("is left alone when the organizer decided it or a date is stored", async () => {
    expect(await planPaymentPaidOn(head({ ...old, decidedBy: "organizer:activenow" }), "2026-12-03", NOW)).toBeNull();
    expect(await planPaymentPaidOn(head({ ...old, confirmationSource: "organizer_ledger" }), "2026-12-03", NOW)).toBeNull();
    expect(await planPaymentPaidOn(head({ ...old, paidOn: "2026-12-01" }), "2026-12-03", NOW)).toBeNull();
    expect(await planPaymentPaidOn(head({ ...old, status: "pending" }), "2026-12-03", NOW)).toBeNull();
  });

  it("shows a dash for the date and the legacy source on the dashboard", () => {
    const rows = dashboardRows([{ ...base("2026-12"), decidedBy: "organizer:activenow", decidedAt: NOW }]);
    expect(rows[0]).toMatchObject({ paidOn: null, confirmationSource: "organizer_ledger" });
  });
});

const dashboardFee: Fee = realFee({ organizer: "Example Organizer" });
const base = (month: string): Payment => ({
  id: `p-${month}`, familyId: FAMILY_ID, feeId: dashboardFee.id, month, amount: 5000, amountSource: "page", status: "paid",
  notifiedAt: null, remindedAt: null, decidedAt: null, decidedBy: null, refundCheckAt: null, createdAt: NOW,
});
const dashboardRows = (payments: Payment[]) =>
  buildDashboard({ children: [{ id: CHILD1, name: "Child One" }], fees: [dashboardFee], payments, today: "2031-03-10", timezone: "UTC" }).paid;

describe("every journal transition", () => {
  const fee = realFee();
  const STORED = { paidOn: "2031-03-02", confirmationSource: "parent_dashboard", organizerConfirmedAt: "2031-03-05T08:00:00.000Z" };
  const headOf = (status: string, extra: Record<string, unknown> = {}): JournalEvent => ({
    familyId: FAMILY_ID, childId: CHILD1, stream: paymentStream(CHILD1, fee.id, "2031-03"), seq: 2, kind: "payment", day: null,
    eventType: "PaymentChanged", contentHash: "h", source: "payments-watch", recordedAt: NOW,
    payload: { ...paymentPayload(fee, { familyId: FAMILY_ID, feeId: fee.id, month: "2031-03", amount: 5000, amountSource: "page" }), status, ...STORED, ...extra },
  });
  const AT = new Date("2031-03-06T08:00:00Z");
  const cases: Array<[string, () => Promise<NewJournalEvent | null>]> = [
    ["planPaymentSent", () => planPaymentSent(headOf("pending"), ["notified"], AT)],
    ["planPaymentCancelled", () => planPaymentCancelled(headOf("pending"), "organizer_void", AT)],
    ["planPaymentReappeared", () => planPaymentReappeared(headOf("cancelled", { cancelReason: "organizer_void" }))],
    ["planPaymentOrganizer", () => planPaymentOrganizer(headOf("paid"), "Other Name")],
    ["planPaymentPaidOn", () => planPaymentPaidOn(headOf("paid", { paidOn: null, organizerConfirmedAt: undefined }), "2031-03-02", AT)],
    ["planPaymentDue", () => planPaymentDue(headOf("pending"), fee, { familyId: FAMILY_ID, feeId: fee.id, month: "2031-03", amount: 6000, amountSource: "page", ...paymentFromStored() })],
  ];
  function paymentFromStored() {
    return { paidOn: STORED.paidOn, confirmationSource: "parent_dashboard" as const, organizerConfirmedAt: new Date(STORED.organizerConfirmedAt) };
  }

  it.each(cases)("%s keeps the stored payment fields", async (_name, plan) => {
    const event = await plan();
    expect(event).not.toBeNull();
    expect(event?.payload.paidOn).toBe(STORED.paidOn);
    expect(event?.payload.confirmationSource).toBe(STORED.confirmationSource);
    if (_name !== "planPaymentPaidOn") expect(event?.payload.organizerConfirmedAt).toBe(STORED.organizerConfirmedAt);
  });

  it("planPaymentDecision sets the source and the date that the caller gives, and keeps the rest", async () => {
    const event = await planPaymentDecision(headOf("pending", { paidOn: undefined, confirmationSource: undefined }), "paid", "1000001", AT, "parent_telegram");
    expect(event?.payload).toMatchObject({ status: "paid", paidOn: null, confirmationSource: "parent_telegram", decidedAt: AT.toISOString() });
  });
});

describe("the source of a decision", () => {
  it("is a required argument of decidePayment", () => {
    const call = () =>
      // @ts-expect-error The confirmation source is required.
      decidePayment({ storage: memoryWith([]), familyId: FAMILY_ID, payment: base("2031-03"), fee: dashboardFee, decision: "paid", decidedBy: "x", at: NOW });
    expect(call).toBeTypeOf("function");
  });
});

describe("the ledger fixtures", () => {
  it.each(LEDGER_SERVICES.map((service) => [service]))("%s has a fixture for the payment date or an explicit unknown date", async (service) => {
    const fixture = PAYMENT_DATE_FIXTURES[service];
    expect(fixture).toBeDefined();
    const storage = memoryWith([account(fixture!.accountId, service as "activenow")]);
    await seedLedger(storage, { accountId: fixture!.accountId, snapshot: fixture!.snapshot });
    const ledger = await pass(storage);
    const derived = ledger.derivedFees[0] ?? ({ ...realFee({ accountId: fixture!.accountId }) } as Fee);
    expect(ledger.source.paidOnFor?.(derived, fixture!.month) ?? null).toBe(fixture!.paidOn);
  });
});

describe("the dashboard", () => {
  const rowOf = (month: string, patch: Partial<Payment>): Payment => ({ ...base(month), ...patch });
  const dashboardDeps = async (payments: Payment[], language: "en" | "pl") => {
    const base = config([]);
    const storage = createMemoryStorage({ configs: [{ ...base, family: { ...base.family, default_language: language } }], now: () => NOW });
    storage.setFee(dashboardFee);
    for (const payment of payments) {
      await storage.appendEvents([{
        familyId: FAMILY_ID, childId: CHILD1, stream: paymentStream(CHILD1, dashboardFee.id, payment.month), seq: 1, kind: "payment", day: null,
        eventType: "PaymentPaid", contentHash: payment.id, source: "payments-watch",
        payload: { ...paymentPayload(dashboardFee, { ...payment }), paidOn: payment.paidOn ?? null, ...(payment.confirmationSource ? { confirmationSource: payment.confirmationSource } : {}) },
      }]);
    }
    return { storage, familyId: FAMILY_ID, now: () => new Date("2031-03-10T08:00:00Z"), readJournal: true, allowlist: [{ user: "adult-one", tokenDigest: await tokenDigest("example-token-one") }] };
  };

  async function render(language: "en" | "pl"): Promise<string> {
    const payments = [
      rowOf("2031-03", { paidOn: "2031-03-02", confirmationSource: "organizer_ledger", decidedAt: new Date("2031-03-04T08:30:00Z"), decidedBy: "organizer:activenow" }),
      rowOf("2031-02", { paidOn: null, confirmationSource: "parent_telegram", decidedAt: new Date("2031-02-05T09:00:00Z"), decidedBy: "1000001" }),
    ];
    const deps = await dashboardDeps(payments, language);
    const login = await handleDashboard(new Request("https://example.test/login", { method: "POST", body: "user=adult-one&token=example-token-one", headers: { "content-type": "application/x-www-form-urlencoded" } }), deps, "");
    const cookie = (login.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    return (await handleDashboard(new Request("https://example.test/", { headers: { cookie } }), deps, "")).text();
  }

  it("shows the payment date, the confirmation time and the confirmation source in separate columns", async () => {
    const html = await render("en");
    if (process.env.PAYMENT_DEMO === "1") writeFileSync("/tmp/payment-date.html", html);
    for (const head of ["Payment date", "Confirmed at", "Confirmation source"]) expect(html).toContain(`<th>${head}</th>`);
    expect(html).toContain("<td>2031-03-02</td><td>2031-03-04 08:30</td>");
    expect(html).toContain("<td>—</td><td>2031-02-05 09:00</td>");
    expect(html).toContain("<td>Telegram</td>");
  });

  it("has Polish texts for the columns and the sources", async () => {
    const html = await render("pl");
    for (const head of ["Data wpłaty", "Potwierdzono", "Źródło potwierdzenia"]) expect(html).toContain(`<th>${head}</th>`);
  });
});
