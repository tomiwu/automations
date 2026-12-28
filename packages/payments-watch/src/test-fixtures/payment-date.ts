import { ACCOUNT_ACTIVENOW, ACCOUNT_EDUSKY, ACCOUNT_MONDO, entry, snapshot } from "./ledger.ts";
import type { LedgerSnapshot } from "@automations/librus-data";

/** Invented ledger of one Service, and the payment date that the ledger must give (`null`: the Service gives no date). */
export interface PaymentDateFixture {
  accountId: string;
  snapshot: LedgerSnapshot;
  month: string;
  paidOn: string | null;
}

/** One fixture for each ledger Service. A Service with no payment date states it with `paidOn: null`. */
export const PAYMENT_DATE_FIXTURES: Record<string, PaymentDateFixture> = {
  activenow: {
    accountId: ACCOUNT_ACTIVENOW,
    month: "2026-12",
    paidOn: "2026-12-06",
    snapshot: snapshot(ACCOUNT_ACTIVENOW, {
      service: "activenow",
      entries: [entry("2026-12-05", "Dance", 5000), entry("2026-12-06", "Payment", 5000, "payment")],
    }),
  },
  edusky: {
    accountId: ACCOUNT_EDUSKY,
    month: "2026-12",
    paidOn: "2026-12-09",
    snapshot: snapshot(ACCOUNT_EDUSKY, {
      service: "edusky",
      entries: [entry("2026-12-01", "Piano", 8000), entry("2026-12-09", "Payment", 8000, "payment")],
    }),
  },
  mondo: {
    accountId: ACCOUNT_MONDO,
    month: "2026-12",
    paidOn: null,
    snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo", entries: [], balance: 0 }),
  },
};
