import type { PaymentStatus } from "@automations/librus-data";
import { describe, expect, it } from "vitest";
import { qrEligibility, type PaymentMethod, type QrEligibilityInput } from "./qr-eligibility.ts";

const base: QrEligibilityInput = {
  status: "pending",
  method: "bank_transfer",
  amount: 12000,
  ledgerOk: true,
  transfer: { nip: "1234563218", nrb: "61109010140000071219812874", recipient: "Example Recipient", title: "Child One 12/2026" },
};
const TEXT = "1234563218|PL|61109010140000071219812874|012000|Example Recipient|Child One 12/2026|||";

const statuses: PaymentStatus[] = ["pending", "paid", "skipped", "cancelled"];
const methods: PaymentMethod[] = ["bank_transfer", "online", "unknown"];

describe("qrEligibility table", () => {
  const rows = statuses.flatMap((status) => methods.map((method) => [status, method] as const));
  it.each(rows)("status %s, method %s", (status, method) => {
    const result = qrEligibility({ ...base, status, method });
    if (status !== "pending") expect(result).toEqual({ reason: "not_pending" });
    else if (method === "online") expect(result).toEqual({ reason: "online_only" });
    else if (method === "unknown") expect(result).toEqual({ reason: "missing_transfer_data" });
    else expect(result).toEqual({ qr: TEXT });
  });
});

describe("qrEligibility reasons", () => {
  it.each([
    ["zero", 0], ["negative", -5], ["fraction", 10.5], ["null", null], ["not a number", Number.NaN],
  ])("gives unknown_amount for %s", (_name, amount) => {
    expect(qrEligibility({ ...base, amount })).toEqual({ reason: "unknown_amount" });
  });

  it("gives stale_ledger when the ledger is not ok", () => {
    expect(qrEligibility({ ...base, ledgerOk: false })).toEqual({ reason: "stale_ledger" });
  });

  it("keeps online_only before stale_ledger", () => {
    expect(qrEligibility({ ...base, method: "online", ledgerOk: false })).toEqual({ reason: "online_only" });
  });

  it("keeps unknown_amount before stale_ledger", () => {
    expect(qrEligibility({ ...base, amount: null, ledgerOk: false })).toEqual({ reason: "unknown_amount" });
  });

  it.each([
    ["bad NRB", { nrb: "61109010140000071219812875" }],
    ["bad NIP", { nip: "1234563219" }],
    ["empty recipient", { recipient: "   " }],
    ["recipient with no allowed character", { recipient: "@@@" }],
  ])("gives invalid_transfer_data for %s", (_name, change) => {
    expect(qrEligibility({ ...base, transfer: { ...base.transfer, ...change } })).toEqual({ reason: "invalid_transfer_data" });
  });

  it("gives a QR without a NIP", () => {
    const result = qrEligibility({ ...base, transfer: { ...base.transfer, nip: "" } });
    expect(result).toEqual({ qr: TEXT.slice(TEXT.indexOf("|")) });
  });
});
