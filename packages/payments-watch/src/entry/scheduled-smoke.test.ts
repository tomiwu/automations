import { createMemoryStorage } from "@automations/librus-data";
import { fakeRuntime, type Config } from "@automations/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OUTCOMES_KEY } from "../scheduled-outcomes.ts";

const FAMILY_ID = "00000000-0000-4000-8000-000000000001";
const CHILD1 = "00000000-0000-4000-8000-0000000000c1";
const config: Config = {
  family: { id: FAMILY_ID, name: "Example Family", timezone: "UTC", default_language: "en" },
  children: [{ id: CHILD1, family_id: FAMILY_ID, name: "Child One", has_librus: true, calendar_id: null }],
  accounts: [],
  activities: [],
  recipients: [{ id: "r1", family_id: FAMILY_ID, telegram_chat_id: "1000001", language: "en", child_ids: [CHILD1] }],
};

const ledgerStore = { data: new Map<string, string>(), async get(key: string) { return this.data.get(key); }, async set(key: string, value: string) { this.data.set(key, value); } };
const storage = createMemoryStorage({ configs: [config] });

vi.mock("./common.ts", () => ({
  entryDeps: async () => ({
    runtime: fakeRuntime({ now: new Date("2026-12-10T08:15:00Z") }),
    storage,
    familyId: FAMILY_ID,
    paymentPhotos: false,
    counters: ledgerStore,
  }),
}));

const { default: scheduledSmoke } = await import("./scheduled-smoke.ts");

describe("scheduled-smoke entry", () => {
  beforeEach(() => {
    ledgerStore.data.clear();
  });

  it("rejects input", async () => {
    await expect(scheduledSmoke({ month: "2026-12" } as never)).rejects.toThrow("Unknown input key(s): month. Permitted keys: none.");
  });

  it("rejects when two scheduled-check runs failed in a row", async () => {
    await ledgerStore.set(OUTCOMES_KEY, JSON.stringify([
      { at: "2026-12-08T08:00:00Z", ok: false },
      { at: "2026-12-09T08:00:00Z", ok: false },
    ]));
    await expect(scheduledSmoke()).rejects.toThrow("two times in a row");
  });

  it("returns ok when the streak is below two", async () => {
    await ledgerStore.set(OUTCOMES_KEY, JSON.stringify([{ at: "2026-12-09T08:00:00Z", ok: false }]));
    expect(await scheduledSmoke()).toMatchObject({ ok: true, month: "2026-12" });
  });
});