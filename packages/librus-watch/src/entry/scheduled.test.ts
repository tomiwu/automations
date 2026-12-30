import { createMemoryStorage } from "@automations/librus-data";
import { countFetches, fakeRuntime } from "@automations/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FAMILY_ID, fakeSource, testConfig } from "../test-fixtures.ts";

const entryDeps = vi.fn();
vi.mock("./common.ts", () => ({ entryDeps, createTelegramMessenger: () => ({ send: async () => undefined }) }));

const { default: scheduled } = await import("./scheduled.ts");

const source = fakeSource();

beforeEach(() => {
  source.timetableError = undefined;
  source.items = {};
  source.lessons = [];
  entryDeps.mockImplementation(async () => ({
    runtime: fakeRuntime({ now: new Date("2026-01-05T04:30:00Z") }),
    storage: createMemoryStorage({ configs: [testConfig()] }),
    familyId: FAMILY_ID,
    counter: countFetches(async () => new Response("")),
    createSource: () => source,
  }));
});

describe("scheduled entry", () => {
  it("rejects input before it reads the deps", async () => {
    entryDeps.mockClear();
    await expect(scheduled({ a: 1 })).rejects.toThrow("Unknown input key(s): a. Permitted keys: none.");
    await expect(scheduled(null as never)).rejects.toThrow("Input must be an object.");
    expect(entryDeps).not.toHaveBeenCalled();
  });

  it("returns ok true when every part succeeded", async () => {
    expect(await scheduled()).toMatchObject({ ok: true });
    expect(await scheduled()).not.toHaveProperty("partialFailures");
  });

  it("returns ok false with the failed part and does not throw when the timetable failed", async () => {
    source.timetableError = "Librus down";
    expect(await scheduled()).toMatchObject({ ok: false, partialFailures: [{ part: "timetable", service: "librus", outcome: "error" }] });
  });
});
