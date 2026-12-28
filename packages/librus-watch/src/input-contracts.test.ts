import { createMemoryStorage } from "@automations/librus-data";
import { fakeRuntime, UNKNOWN_CHILD_MESSAGE } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { calendarExport, childrenExport, eventsExport, lessonsExport, upcomingExport, type ExportDeps } from "./exports.ts";
import { INPUT_KEYS } from "./input-contracts.ts";
import { storedLessonsExport } from "./stored-lessons.ts";
import { streamHistoryExport } from "./stream-history.ts";
import { CHILD1, FAMILY_ID, testConfig } from "./test-fixtures.ts";

function deps(): ExportDeps {
  return { runtime: fakeRuntime(), storage: createMemoryStorage({ configs: [testConfig()] }), familyId: FAMILY_ID };
}

type Export = (deps: ExportDeps, input: unknown) => Promise<unknown>;

const exportsOfKeys: [keyof typeof INPUT_KEYS, Export][] = [
  ["./upcoming", upcomingExport],
  ["./lessons", lessonsExport],
  ["./calendar", calendarExport],
  ["./children", childrenExport],
  ["./events", eventsExport],
  ["./stored-lessons", storedLessonsExport],
  ["./stream-history", streamHistoryExport],
];

describe("input contracts of the exports", () => {
  it.each(exportsOfKeys)("%s names its permitted keys in the error for an unknown key", async (name, run) => {
    const permitted = INPUT_KEYS[name].length === 0 ? "none" : INPUT_KEYS[name].join(", ");
    await expect(run(deps(), { zzUnknown: 1 })).rejects.toThrow(`Unknown input key(s): zzUnknown. Permitted keys: ${permitted}.`);
  });

  it.each([
    [{ child: "x", days: 7 }, "Unknown input key(s): child, days. Permitted keys: childId."],
    [{ child_id: "x" }, "Unknown input key(s): child_id. Permitted keys: childId."],
  ])("rejects the wrong keys of a calendar caller %j", async (input, message) => {
    await expect(lessonsExport(deps(), input)).rejects.toThrow(message);
    await expect(calendarExport(deps(), input)).rejects.toThrow(message);
  });

  it("rejects a child name as childId and does not repeat it", async () => {
    const failure = await storedLessonsExport(deps(), { childId: "Child One" }).catch((error: unknown) => error);
    expect((failure as Error).message).toBe(UNKNOWN_CHILD_MESSAGE);
    expect((failure as Error).message).not.toContain("Child One");
    expect((failure as Error).message).toContain("UUID");
    expect((failure as Error).message).toContain("./children");
  });

  it("still accepts a childId from ./children", async () => {
    const result = (await storedLessonsExport(deps(), { childId: CHILD1 })) as { childId: string };
    expect(result.childId).toBe(CHILD1);
  });
});
