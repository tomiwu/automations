import { createMemoryStorage, type Fee } from "@automations/librus-data";
import { fakeRuntime, type Config } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { deploySmokeExport } from "./deploy-smoke.ts";
import { OUTCOMES_KEY, type ScheduledOutcome } from "./scheduled-outcomes.ts";

const FAMILY_ID = "00000000-0000-4000-8000-000000000001";
const CHILD1 = "00000000-0000-4000-8000-0000000000c1";
const FEE1 = "00000000-0000-4000-8000-0000000000f1";

const config: Config = {
  family: { id: FAMILY_ID, name: "Example Family", timezone: "UTC", default_language: "en" },
  children: [{ id: CHILD1, family_id: FAMILY_ID, name: "Child One", has_librus: true, calendar_id: null }],
  accounts: [],
  activities: [],
  recipients: [{ id: "r1", family_id: FAMILY_ID, telegram_chat_id: "1000001", language: "en", child_ids: [CHILD1] }],
};

const baseFee = (overrides: Partial<Fee> = {}): Fee => ({
  id: FEE1,
  familyId: FAMILY_ID,
  childId: CHILD1,
  organizer: "Example Organizer",
  recipientName: "Example Recipient",
  nip: null,
  account: "61109010140000071219812874",
  title: "Example fee",
  dueDay: 20,
  notifyDay: 5,
  reminderDay: 15,
  amounts: { "2026-12": 12000 },
  sourceUrl: null,
  accountId: null,
  enabled: true,
  ...overrides,
});

function outcomesStore(rows: ScheduledOutcome[]) {
  let raw = JSON.stringify(rows);
  return { async get(key: string) { return key === OUTCOMES_KEY ? raw : undefined; }, async set(key: string, value: string) { if (key === OUTCOMES_KEY) raw = value; } };
}

async function setup(fees: Fee[] = [baseFee()], now = "2026-12-10T09:00:00Z", outcomes: ScheduledOutcome[] = []) {
  const storage = createMemoryStorage({ configs: [config] });
  for (const fee of fees) storage.setFee(fee);
  const runtime = fakeRuntime({ now: new Date(now) });
  return {
    runtime,
    storage,
    familyId: FAMILY_ID,
    outcomes: outcomesStore(outcomes),
  };
}

describe("deploySmokeExport", () => {
  it("reports fee counts, payment heads and lastSavedAt without personal data", async () => {
    const out = await deploySmokeExport(await setup());
    expect(out).toMatchObject({
      timezone: "UTC",
      month: "2026-12",
      feeCount: 1,
      enabledFeeCount: 1,
      paymentHeadCount: 0,
      childrenWithEnabledFee: [CHILD1],
      lastSavedAt: { [CHILD1]: null },
      diagnosis: ["check_missing"],
    });
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/Child One|Example Organizer|1000001|61109010140000071219812874/);
  });

  it("diagnoses no fee rows", async () => {
    const out = await deploySmokeExport(await setup([]));
    expect(out.diagnosis).toContain("no_fee_rows");
  });

  it("diagnoses all fees disabled", async () => {
    const out = await deploySmokeExport(await setup([baseFee({ enabled: false })]));
    expect(out.diagnosis).toContain("all_fees_disabled");
  });

  it("diagnoses before notify day when there are no payment heads", async () => {
    const out = await deploySmokeExport(await setup([baseFee({ notifyDay: 20 })], "2026-12-10T09:00:00Z"));
    expect(out.diagnosis).toEqual(expect.arrayContaining(["before_notify_day", "check_missing"]));
  });

  it("diagnoses no amount for the month when notify day passed", async () => {
    const out = await deploySmokeExport(await setup([baseFee({ amounts: {} })], "2026-12-10T09:00:00Z"));
    expect(out.diagnosis).toEqual(expect.arrayContaining(["no_amount_for_month", "check_missing"]));
  });

  it("flags two failed scheduled runs in a row", async () => {
    const rows: ScheduledOutcome[] = [
      { at: "2026-12-07T08:00:00Z", ok: false },
      { at: "2026-12-08T08:00:00Z", ok: false },
    ];
    const out = await deploySmokeExport(await setup([baseFee()], "2026-12-10T09:00:00Z", rows));
    expect(out.scheduledConsecutiveFailures).toBe(2);
    expect(out.scheduledAlert).toBe("two_failures_in_a_row");
  });

  it("rejects unknown input keys", async () => {
    const deps = await setup();
    await expect(deploySmokeExport(deps, { extra: 1 })).rejects.toThrow("Unknown input");
  });
});