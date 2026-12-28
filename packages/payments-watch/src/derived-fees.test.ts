import { describe, expect, it } from "vitest";
import { fakeRuntime } from "@automations/shared";
import { derivedFeeId } from "@automations/librus-data";
import { listEffectiveFees, fallbackFeeFromHead, withFallbackFees } from "./effective-fees.ts";
import { createConfigFeeSource } from "./fee-source.ts";
import { prepareLedgerPass } from "./ledger-pass.ts";
import { runPayments } from "./engine.ts";
import { ACCOUNT_ACTIVENOW, account, entry, FAMILY_ID, memoryWith, NOW, realFee, seedLedger, snapshot } from "./test-fixtures/ledger.ts";

const activenow = account(ACCOUNT_ACTIVENOW, "activenow");

async function withPayment() {
  const storage = memoryWith([activenow]);
  await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-15", "Dance", 12000)], transfer: { recipientName: "Example Recipient", payuOnly: true, paymentUrl: "https://organizer.example.org/pay" } }) });
  const ledger = await prepareLedgerPass({ runtime: fakeRuntime({ now: NOW }), storage, familyId: FAMILY_ID, remindersEnabled: true, journalPrimary: true, fallback: createConfigFeeSource() });
  await runPayments({ remindersEnabled: true, familyId: FAMILY_ID, storage, source: ledger.source, now: NOW, journalPrimary: true, derivedFees: ledger.derivedFees });
  return storage;
}

describe("listEffectiveFees", () => {
  it("gives the real Fees only when the Journal is not primary", async () => {
    const storage = await withPayment();
    storage.setFee(realFee());
    expect((await listEffectiveFees(storage, FAMILY_ID)).map((fee) => fee.id)).toEqual([realFee().id]);
  });

  it("adds the derived Fee of a stored Payment from the fresh ledger, with the transfer data", async () => {
    const storage = await withPayment();
    const fees = await listEffectiveFees(storage, FAMILY_ID, { journalPrimary: true, now: NOW });
    expect(fees).toHaveLength(1);
    expect(fees[0]).toMatchObject({ id: derivedFeeId(ACCOUNT_ACTIVENOW, "Dance"), payuOnly: true, paymentUrl: "https://organizer.example.org/pay" });
  });

  it("rebuilds a fallback Fee from the Payment head when the ledger is not fresh", async () => {
    const storage = await withPayment();
    const fees = await listEffectiveFees(storage, FAMILY_ID, { journalPrimary: true, now: new Date("2026-12-20T08:00:00Z") });
    expect(fees).toHaveLength(1);
    expect(fees[0]).toMatchObject({ id: derivedFeeId(ACCOUNT_ACTIVENOW, "Dance"), organizer: "ActiveNow", dueDay: 15, account: "", accountId: null });
  });

  it("does not read the ledgers when `withLedgers` is false", async () => {
    const storage = await withPayment();
    const fees = await listEffectiveFees(storage, FAMILY_ID, { journalPrimary: true, now: NOW, withLedgers: false });
    expect(fees[0]?.payuOnly).toBe(false);
  });

  it("builds no fallback Fee from a head with no Fee ID, and keeps a known Fee", async () => {
    const storage = await withPayment();
    const [head] = await storage.listHeads(FAMILY_ID, { kinds: ["payment"] });
    expect(fallbackFeeFromHead({ ...head!, payload: { ...head!.payload, feeId: "" } })).toBeUndefined();
    const known = realFee({ id: String(head!.payload.feeId) });
    expect(withFallbackFees([known], [head!])).toEqual([known]);
    expect(fallbackFeeFromHead({ ...head!, payload: { ...head!.payload, dueDay: null } })?.dueDay).toBeNull();
  });
});
