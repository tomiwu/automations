import { createMemoryStorage, type Fee } from "@automations/librus-data";
import type { Config } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { checkMonth, formatConsistencyReport, paymentsConsistencyForMonth } from "./payments-consistency-check.ts";

const FAMILY = "00000000-0000-4000-8000-000000000001";
const CHILD = "00000000-0000-4000-8000-0000000000c1";
const config: Config = {
  family: { id: FAMILY, name: "Example Family", timezone: "Europe/Warsaw", default_language: "en" },
  children: [{ id: CHILD, family_id: FAMILY, name: "Child One", has_librus: true, calendar_id: null }],
  accounts: [],
  activities: [],
  recipients: [],
};
const fee: Fee = {
  id: "00000000-0000-4000-8000-0000000000f1",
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
const STREAM = `payment:${CHILD}:${fee.id}:2026-12`;

describe("checkMonth", () => {
  it("rejects a bad month", () => {
    expect(() => checkMonth("2026-13")).toThrow("YYYY-MM");
  });
});

describe("paymentsConsistencyForMonth", () => {
  it("reports a match for one month and ignores other months", async () => {
    const storage = createMemoryStorage({ configs: [config] });
    storage.setFee(fee);
    const payment = await storage.upsertPayment({ familyId: FAMILY, feeId: fee.id, month: "2026-12", amount: 15050, amountSource: "config" });
    await storage.appendEvents([
      {
        familyId: FAMILY,
        childId: CHILD,
        stream: STREAM,
        seq: 1,
        kind: "payment",
        day: "2026-12-20",
        eventType: "PaymentDue",
        payload: { status: "pending", amount: 15050, amountSource: "config", feeId: fee.id, month: "2026-12", notifiedAt: null, remindedAt: null, decidedAt: null, decidedBy: null },
        contentHash: "h1",
        source: "payments-watch",
      },
      {
        familyId: FAMILY,
        childId: CHILD,
        stream: `payment:${CHILD}:${fee.id}:2026-11`,
        seq: 1,
        kind: "payment",
        day: "2026-11-20",
        eventType: "PaymentPaid",
        payload: { status: "paid", amount: 1, amountSource: "config", feeId: fee.id, month: "2026-11" },
        contentHash: "h2",
        source: "payments-watch",
      },
    ]);
    const report = await paymentsConsistencyForMonth(storage, FAMILY, "2026-12");
    expect(report).toMatchObject({ month: "2026-12", journalCount: 1, tableCount: 1, differences: [] });
    await storage.setPaymentStatus(payment.id, "paid", "1000001");
    const mismatch = await paymentsConsistencyForMonth(storage, FAMILY, "2026-12");
    expect(mismatch.differences).toEqual([{ stream: STREAM, paymentId: payment.id, problem: "mismatch", field: "status" }]);
    expect(formatConsistencyReport(mismatch).join("\n")).not.toContain("15050");
  });
});