import type { LedgerSnapshot } from "@automations/librus-data";
import { ACCOUNT_ACTIVENOW, ACCOUNT_EDUSKY, ACCOUNT_MONDO, entry, snapshot } from "./ledger.ts";

/** Invented saved ledger of one Service with one unpaid charge in the current month, and the amount that the Payment must have. */
export interface UnpaidLedgerFixture {
  accountId: string;
  snapshot: LedgerSnapshot;
  amount: number;
}

/** One fixture for each ledger Service. A new Service fails the test until it has an entry here. */
export const UNPAID_LEDGER_FIXTURES: Record<string, UnpaidLedgerFixture> = {
  activenow: {
    accountId: ACCOUNT_ACTIVENOW,
    amount: 5000,
    snapshot: snapshot(ACCOUNT_ACTIVENOW, { service: "activenow", entries: [entry("2026-12-05", "Dance", 5000)] }),
  },
  edusky: {
    accountId: ACCOUNT_EDUSKY,
    amount: 8000,
    snapshot: snapshot(ACCOUNT_EDUSKY, { service: "edusky", entries: [entry("2026-12-01", "Piano", 8000)] }),
  },
  mondo: {
    accountId: ACCOUNT_MONDO,
    amount: 4000,
    snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo", entries: [], balance: -4000 }),
  },
};
