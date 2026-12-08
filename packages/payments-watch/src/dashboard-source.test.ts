import { createMemoryStorage, type Fee } from "@automations/librus-data";
import type { Config } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { buildDashboard } from "./dashboard-data.ts";
import { loadDashboardPayments } from "./dashboard-source.ts";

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

describe("loadDashboardPayments", () => {
  it("gives the same Dashboard view from the table and from the Journal heads", async () => {
    const storage = createMemoryStorage({ configs: [config] });
    storage.setFee(fee);
    await storage.upsertPayment({ familyId: FAMILY, feeId: fee.id, month: "2026-12", amount: 15050, amountSource: "page" });
    const paid = await storage.upsertPayment({ familyId: FAMILY, feeId: fee.id, month: "2026-11", amount: 12000, amountSource: "config" });
    await storage.setPaymentStatus(paid.id, "paid", "organizer:activenow");
    await storage.appendEvents([
      {
        familyId: FAMILY,
        childId: CHILD,
        stream: `payment:${CHILD}:${fee.id}:2026-12`,
        seq: 1,
        kind: "payment",
        day: "2026-12-20",
        eventType: "PaymentDue",
        payload: { status: "pending", amount: 15050, amountSource: "page", feeId: fee.id, month: "2026-12", notifiedAt: null, remindedAt: null, decidedAt: null, decidedBy: null },
        contentHash: "h-december",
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
        payload: {
          status: "paid",
          amount: 12000,
          amountSource: "config",
          feeId: fee.id,
          month: "2026-11",
          notifiedAt: null,
          remindedAt: null,
          decidedAt: "2026-11-21T08:00:00.000Z",
          decidedBy: "organizer:activenow",
        },
        contentHash: "h-november",
        source: "payments-watch",
      },
    ]);
    const fees = [fee];
    const input = { children: config.children, fees, today: "2026-12-10", timezone: "Europe/Warsaw" };
    const fromTable = buildDashboard({ ...input, payments: await loadDashboardPayments(storage, FAMILY, fees, false) });
    const fromJournal = buildDashboard({ ...input, payments: await loadDashboardPayments(storage, FAMILY, fees, true) });
    expect(fromJournal.paid.map((row) => row.paymentId)).toEqual(fromTable.paid.map((row) => row.paymentId));
    expect(fromJournal.unpaid.map((row) => row.amount)).toEqual(fromTable.unpaid.map((row) => row.amount));
    expect(fromJournal.paid[0]?.markedBy).toEqual(fromTable.paid[0]?.markedBy);
  });
});