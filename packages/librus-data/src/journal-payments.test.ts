import { describe, expect, it } from "vitest";
import { paymentIdForStream, paymentsFromJournalHeads } from "./journal-payments.ts";
import type { Fee, JournalEvent, Payment } from "./storage.ts";

const FAMILY = "00000000-0000-4000-8000-000000000001";
const CHILD = "00000000-0000-4000-8000-0000000000c1";
const FEE = "00000000-0000-4000-8000-0000000000f1";
const STREAM = `payment:${CHILD}:${FEE}:2026-12`;

const fee: Fee = {
  id: FEE,
  familyId: FAMILY,
  childId: CHILD,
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
};

function headOf(over: Partial<JournalEvent["payload"]> = {}): JournalEvent {
  return {
    familyId: FAMILY,
    childId: CHILD,
    stream: STREAM,
    seq: 1,
    kind: "payment",
    day: "2026-12-20",
    eventType: "PaymentDue",
    payload: {
      status: "pending",
      amount: 15050,
      amountSource: "config",
      feeId: FEE,
      month: "2026-12",
      notifiedAt: null,
      remindedAt: null,
      decidedAt: null,
      decidedBy: null,
      ...over,
    },
    contentHash: "hash",
    source: "payments-watch",
    recordedAt: new Date("2026-12-10T08:00:00Z"),
  };
}

describe("paymentIdForStream", () => {
  it("is stable for one stream", () => {
    expect(paymentIdForStream(STREAM)).toBe(paymentIdForStream(STREAM));
    expect(paymentIdForStream(STREAM)).toMatch(/^[0-9a-f-]{36}$/);
  });
});

describe("paymentsFromJournalHeads", () => {
  const table: Payment = {
    id: "p-table",
    familyId: FAMILY,
    feeId: FEE,
    month: "2026-12",
    amount: 15050,
    amountSource: "config",
    status: "pending",
    notifiedAt: null,
    remindedAt: null,
    decidedAt: null,
    decidedBy: null,
    refundCheckAt: new Date("2026-12-15T08:00:00Z"),
    createdAt: new Date("2026-12-01T00:00:00Z"),
  };

  it("uses the table id and refund flag when a row exists", () => {
    const [payment] = paymentsFromJournalHeads([headOf()], [fee], FAMILY, [table]);
    expect(payment).toMatchObject({ id: "p-table", refundCheckAt: table.refundCheckAt });
  });

  it("uses a stream id when the projection has no row", () => {
    const [payment] = paymentsFromJournalHeads([headOf()], [fee], FAMILY, []);
    expect(payment?.id).toBe(paymentIdForStream(STREAM));
    expect(payment?.refundCheckAt).toBeNull();
  });

  it("leaves out heads without a fee or a status", () => {
    expect(paymentsFromJournalHeads([headOf({ feeId: "", status: "pending" }), headOf({ status: "open" })], [fee], FAMILY, [])).toEqual([]);
  });
});
describe("the stored due day of a Payment (#381)", () => {
  it("reads the due day of the head payload", () => {
    const [payment] = paymentsFromJournalHeads([headOf({ dueDay: 1 })], [fee], FAMILY, []);
    expect(payment!.dueDay).toBe(1);
  });

  it("reads a null due day and leaves the field out when the payload has none", () => {
    expect(paymentsFromJournalHeads([headOf({ dueDay: null })], [fee], FAMILY, [])[0]!.dueDay).toBeNull();
    expect("dueDay" in paymentsFromJournalHeads([headOf()], [fee], FAMILY, [])[0]!).toBe(false);
  });
});
