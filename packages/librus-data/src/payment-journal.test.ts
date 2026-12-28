import { describe, expect, it } from "vitest";
import { contentHash } from "./journal.ts";
import {
  planPaymentCancelled,
  checkCompletedForPayments,
  paymentPayload,
  paymentStream,
  planPaymentDecision,
  planPaymentDue,
  planPaymentOrganizer,
  planPaymentPaidOn,
  planPaymentReappeared,
  planPaymentSent,
} from "./payment-journal.ts";
import type { PaymentInput } from "./payment-journal.ts";
import { CHILD_ID, FAMILY_ID, FEE_ID, exampleFee } from "./fixtures.ts";
import type { JournalEvent } from "./storage.ts";

const fee = exampleFee();
const AT = new Date("2025-01-12T08:00:00Z");

const payment = (overrides: Partial<PaymentInput> = {}): PaymentInput => ({
  familyId: FAMILY_ID,
  feeId: FEE_ID,
  month: "2025-01",
  amount: 15000,
  amountSource: "config",
  ...overrides,
});

async function headOf(input: PaymentInput, eventType = "PaymentDue", seq = 1): Promise<JournalEvent> {
  const payload = paymentPayload(fee, input);
  return {
    familyId: FAMILY_ID,
    childId: CHILD_ID,
    stream: paymentStream(CHILD_ID, FEE_ID, input.month),
    seq,
    kind: "payment",
    day: "2025-01-15",
    eventType,
    payload,
    contentHash: await contentHash(payload),
    source: "payments-watch",
    recordedAt: AT,
  };
}

describe("paymentStream", () => {
  it("joins Child, Fee and month", () => {
    expect(paymentStream("c1", "f1", "2025-01")).toBe("payment:c1:f1:2025-01");
  });
});

describe("paymentPayload", () => {
  it("holds the full state with ISO dates", () => {
    const payload = paymentPayload(fee, payment({ status: "paid", notifiedAt: AT, decidedBy: "1000001" }));
    expect(payload).toEqual({
      status: "paid",
      amount: 15000,
      amountSource: "config",
      dueDay: 15,
      organizer: "Example Organizer",
      month: "2025-01",
      feeId: FEE_ID,
      childId: CHILD_ID,
      familyId: FAMILY_ID,
      notifiedAt: AT.toISOString(),
      remindedAt: null,
      decidedAt: null,
      decidedBy: "1000001",
    });
  });

  it("holds no account, NIP, title, recipient name or source URL", () => {
    const secret = exampleFee({ nip: "1234567890", sourceUrl: "https://example.org/fee" });
    const text = JSON.stringify(paymentPayload(secret, payment()));
    for (const value of [secret.account, "1234567890", secret.title, secret.recipientName, "https://example.org/fee"]) {
      expect(text).not.toContain(value);
    }
  });
});

describe("planPaymentDue", () => {
  it("gives PaymentDue with seq 1 when there is no head", async () => {
    const event = await planPaymentDue(undefined, fee, payment());
    expect(event).toMatchObject({
      familyId: FAMILY_ID,
      childId: CHILD_ID,
      stream: `payment:${CHILD_ID}:${FEE_ID}:2025-01`,
      seq: 1,
      kind: "payment",
      day: "2025-01-15",
      eventType: "PaymentDue",
      source: "payments-watch",
    });
    expect(event?.contentHash).toBe(await contentHash(event?.payload));
  });

  it("pads a one-digit due day", async () => {
    const event = await planPaymentDue(undefined, exampleFee({ dueDay: 5 }), payment());
    expect(event?.day).toBe("2025-01-05");
  });

  it("gives nothing when the hash is the same", async () => {
    expect(await planPaymentDue(await headOf(payment()), fee, payment())).toBeNull();
  });

  it("gives PaymentChanged with the next seq when the amount changes", async () => {
    const event = await planPaymentDue(await headOf(payment()), fee, payment({ amount: 16000, amountSource: "page" }));
    expect(event).toMatchObject({ seq: 2, eventType: "PaymentChanged", payload: { amount: 16000, amountSource: "page" } });
  });

  it("gives nothing when the head is decided", async () => {
    const head = await headOf(payment({ status: "paid" }), "PaymentPaid");
    expect(await planPaymentDue(head, fee, payment({ amount: 16000 }))).toBeNull();
  });

  it("gives nothing for an amount of 0 or less", async () => {
    expect(await planPaymentDue(undefined, fee, payment({ amount: 0 }))).toBeNull();
    expect(await planPaymentDue(await headOf(payment()), fee, payment({ amount: -1 }))).toBeNull();
  });
});

describe("planPaymentDecision", () => {
  it("gives PaymentPaid for a pending head", async () => {
    const event = await planPaymentDecision(await headOf(payment()), "paid", "1000001", AT, "parent_dashboard");
    expect(event).toMatchObject({
      seq: 2,
      kind: "payment",
      day: "2025-01-15",
      eventType: "PaymentPaid",
      source: "payments-watch",
      payload: { status: "paid", decidedBy: "1000001", decidedAt: AT.toISOString(), amount: 15000 },
    });
    expect(event?.contentHash).toBe(await contentHash(event?.payload));
  });

  it("gives PaymentSkipped for a pending head", async () => {
    const event = await planPaymentDecision(await headOf(payment()), "skipped", "1000001", AT, "parent_dashboard");
    expect(event).toMatchObject({ eventType: "PaymentSkipped", payload: { status: "skipped" } });
  });

  it("gives nothing for a second decision", async () => {
    const head = await headOf(payment({ status: "paid" }), "PaymentPaid", 2);
    expect(await planPaymentDecision(head, "skipped", "1000001", AT, "parent_dashboard")).toBeNull();
  });
});

describe("checkCompletedForPayments", () => {
  it("gives a CheckCompleted event in the check stream of the Child", async () => {
    const event = await checkCompletedForPayments(FAMILY_ID, CHILD_ID, AT);
    expect(event).toMatchObject({
      childId: CHILD_ID,
      stream: `check:payments-watch:${CHILD_ID}`,
      seq: 1,
      kind: "check",
      day: "2025-01-12",
      eventType: "CheckCompleted",
      source: "payments-watch",
    });
  });
});

describe("planPaymentSent", () => {
  it("sets the sent time and keeps the amount, the source and the other time", async () => {
    const head = await headOf(payment({ notifiedAt: new Date("2025-01-10T08:00:00Z") }));
    const event = await planPaymentSent(head, ["notified", "reminded"], AT);
    expect(event).toMatchObject({ eventType: "PaymentChanged", seq: 2, stream: head.stream, kind: "payment" });
    expect(event?.payload).toMatchObject({
      amount: 15000,
      amountSource: "config",
      notifiedAt: "2025-01-10T08:00:00.000Z",
      remindedAt: AT.toISOString(),
    });
  });

  it("gives null when the times are set already", async () => {
    const head = await headOf(payment({ notifiedAt: AT }));
    expect(await planPaymentSent(head, ["notified"], new Date("2025-01-13T08:00:00Z"))).toBeNull();
  });

  it("gives null for a Payment that is not pending", async () => {
    const head = await headOf(payment({ status: "paid" }));
    expect(await planPaymentSent(head, ["reminded"], AT)).toBeNull();
  });
});

describe("planPaymentCancelled", () => {
  const at = new Date("2026-12-12T08:00:00Z");
  const headWith = (status: string): JournalEvent => ({
    familyId: "fam", childId: "c1", stream: "payment:c1:f1:2026-12", seq: 2, kind: "payment", day: "2026-12-20",
    eventType: "PaymentChanged", contentHash: "h", source: "payments-watch", recordedAt: at,
    payload: { status, amount: 15050, amountSource: "config", notifiedAt: "2026-12-10T08:00:00.000Z", remindedAt: null, decidedAt: null, decidedBy: null },
  });

  it("cancels a pending head with the full state, the reason and the time; the decision fields stay", async () => {
    const event = await planPaymentCancelled(headWith("pending"), "fee_disabled", at);
    expect(event).toMatchObject({ stream: "payment:c1:f1:2026-12", seq: 3, eventType: "PaymentCancelled", kind: "payment", day: "2026-12-20" });
    expect(event!.payload).toEqual({
      status: "cancelled", amount: 15050, amountSource: "config", notifiedAt: "2026-12-10T08:00:00.000Z", remindedAt: null,
      decidedAt: null, decidedBy: null, cancelReason: "fee_disabled", cancelledAt: "2026-12-12T08:00:00.000Z",
    });
  });

  it("adds the optional evidence", async () => {
    const event = await planPaymentCancelled(headWith("pending"), "organizer_void", at, "example:missing_after_2_checks");
    expect(event!.payload.cancelEvidence).toBe("example:missing_after_2_checks");
  });

  it.each(["paid", "skipped", "cancelled"])("gives null for a %s head", async (status) => {
    expect(await planPaymentCancelled(headWith(status), "fee_disabled", at)).toBeNull();
  });
});

describe("planPaymentReappeared", () => {
  const cancelled = async (reason: string): Promise<JournalEvent> => {
    const head = await headOf(payment({ notifiedAt: AT }));
    const base = { ...head, seq: 2, payload: { ...head.payload, status: "cancelled", cancelReason: reason, cancelledAt: AT.toISOString(), cancelEvidence: "plain:charge_absent" } };
    return { ...base, eventType: "PaymentCancelled" };
  };

  it.each(["organizer_void", "organizer_withdrawn"])("gives PaymentDue with the pending state for a %s head", async (reason) => {
    const head = await cancelled(reason);
    const event = await planPaymentReappeared(head);
    expect(event).toMatchObject({ stream: head.stream, seq: 3, eventType: "PaymentDue", kind: "payment" });
    expect(event!.payload).toMatchObject({ status: "pending", amount: 15000, notifiedAt: AT.toISOString() });
    expect(Object.keys(event!.payload)).not.toContain("cancelReason");
    expect(Object.keys(event!.payload)).not.toContain("cancelledAt");
    expect(Object.keys(event!.payload)).not.toContain("cancelEvidence");
  });

  it("gives null for a fee_disabled head and for a head that is not cancelled", async () => {
    expect(await planPaymentReappeared(await cancelled("fee_disabled"))).toBeNull();
    expect(await planPaymentReappeared(await headOf(payment()))).toBeNull();
  });
});

describe("planPaymentOrganizer", () => {
  it.each(["pending", "paid", "skipped", "cancelled"] as const)("changes only the organizer of a %s head", async (status) => {
    const head = await headOf(payment({ status, decidedAt: AT, decidedBy: "1000001" }));
    const event = await planPaymentOrganizer(head, "Example School - Piano");
    expect(event).toMatchObject({ eventType: "PaymentChanged", seq: head.seq + 1, stream: head.stream, kind: "payment", day: head.day });
    expect(event?.payload).toEqual({ ...head.payload, organizer: "Example School - Piano" });
    expect(event?.contentHash).toBe(await contentHash(event!.payload));
  });

  it("gives null when the organizer is the same, so a repeated run appends nothing", async () => {
    const head = await headOf(payment());
    expect(await planPaymentOrganizer(head, String(head.payload.organizer))).toBeNull();
  });
});

describe("planPaymentPaidOn", () => {
  const decided = { status: "paid", decidedAt: AT.toISOString(), decidedBy: "1000001", confirmationSource: "parent_telegram", paidOn: null };
  const head = async (extra: Record<string, unknown>): Promise<JournalEvent> => ({
    ...(await headOf(payment(), "PaymentPaid", 2)),
    payload: { ...paymentPayload(fee, payment()), ...decided, ...extra },
  });

  it("adds the date and the organizer confirmation time and keeps the parent data", async () => {
    const event = await planPaymentPaidOn(await head({}), "2025-01-10", AT);
    expect(event).toMatchObject({ seq: 3, eventType: "PaymentChanged", payload: { ...decided, paidOn: "2025-01-10", organizerConfirmedAt: AT.toISOString() } });
  });

  it("treats an old event with a parent user as a parent decision", async () => {
    const event = await planPaymentPaidOn(await head({ confirmationSource: undefined }), "2025-01-10", AT);
    expect(event?.payload.paidOn).toBe("2025-01-10");
  });

  it.each([
    ["no date", {}, null],
    ["a bad date", {}, "10.01.2025"],
    ["an organizer ledger decision", { confirmationSource: "organizer_ledger" }, "2025-01-10"],
    ["an old organizer decision", { confirmationSource: undefined, decidedBy: "organizer:activenow" }, "2025-01-10"],
    ["a stored date", { paidOn: "2025-01-02" }, "2025-01-10"],
    ["a pending head", { status: "pending" }, "2025-01-10"],
  ])("gives null for %s", async (_name, extra, paidOn) => {
    expect(await planPaymentPaidOn(await head(extra), paidOn, AT)).toBeNull();
  });
});
