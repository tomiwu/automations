import { describe, expect, it } from "vitest";
import { loadLedgerStates, freshSnapshots } from "./ledger-view.ts";
import { previewPayments } from "./preview-payments.ts";
import { ACCOUNT_ACTIVENOW, FAMILY_ID, NOW, account, config, entry, hoursBefore, memoryWith, seedLedger, snapshot } from "./test-fixtures/ledger.ts";

const PAUSE = { since: hoursBefore(30), deployment: "deploy-a" };
const FAILURE = { signature: "error:ActiveNow settlements: table not found", count: 2 };

/** A saved good snapshot, and a newer check head that says the Account is paused. */
async function pausedSetup(readAtHours: number, checkExtra: Record<string, unknown>) {
  const storage = memoryWith([account(ACCOUNT_ACTIVENOW, "activenow")]);
  await seedLedger(storage, {
    accountId: ACCOUNT_ACTIVENOW,
    snapshot: snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-05", "Dance", 5000)] }),
    outcome: "error",
    readAt: hoursBefore(readAtHours),
    checkExtra,
  });
  return storage;
}

describe("a paused ledger Account", () => {
  it.each([
    ["a pause that is recent", 1],
    ["a pause with a check head that is much older than the age limit", 80],
  ])("is not fresh with the reason paused for %s", async (_name, hours) => {
    const storage = await pausedSetup(hours, { failure: FAILURE, pause: PAUSE });
    const states = await loadLedgerStates(storage, FAMILY_ID, config([account(ACCOUNT_ACTIVENOW, "activenow")]), NOW);
    expect(states[0]).toMatchObject({ fresh: false, reason: "paused" });
    expect(states[0]?.snapshot).toBeUndefined();
    expect(freshSnapshots(states)).toEqual([]);
  });

  it("is not fresh, even when the pause in the head cannot be read", async () => {
    const storage = await pausedSetup(1, { pause: "garbage" });
    const [state] = await loadLedgerStates(storage, FAMILY_ID, config([account(ACCOUNT_ACTIVENOW, "activenow")]), NOW);
    expect(state).toMatchObject({ fresh: false, reason: "paused" });
  });

  it("is not fresh even when the outcome of the head says ok (a head with a pause never counts as a good check)", async () => {
    const storage = await pausedSetup(1, { outcome: "ok", pause: PAUSE });
    const [state] = await loadLedgerStates(storage, FAMILY_ID, config([account(ACCOUNT_ACTIVENOW, "activenow")]), NOW);
    expect(state).toMatchObject({ fresh: false, reason: "paused" });
  });

  it("shows in the payment preview as could_not_check, with no amount and not as nothing to pay", async () => {
    const storage = await pausedSetup(1, { failure: FAILURE, pause: PAUSE });
    const preview = await previewPayments({ storage, familyId: FAMILY_ID, now: () => NOW });
    expect(preview.items).toEqual([expect.objectContaining({ status: "could_not_check", amount: null, reason: "paused", organizer: "activenow" })]);
    expect(preview.summary).toMatchObject({ could_not_check: 1, due: 0, upcoming: 0, total: 1 });
  });
});
