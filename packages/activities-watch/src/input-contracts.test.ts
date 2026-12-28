import { createMemoryStorage } from "@automations/librus-data";
import { fakeRuntime, UNKNOWN_CHILD_MESSAGE } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { activenowBillingShapeExport } from "./activenow-billing-shape.ts";
import { activenowLedgerExport } from "./activenow-ledger-export.ts";
import { eduskyBillingShapeExport } from "./edusky-billing-shape.ts";
import { afterSchoolExport, sessionsExport } from "./exports.ts";
import { INPUT_KEYS } from "./input-contracts.ts";
import { mondoBillingShapeExport } from "./mondo-billing-shape.ts";
import { storedSessionsExport } from "./stored-sessions.ts";
import { CHILD1, FAMILY_ID, testConfig } from "./test-fixtures.ts";

// The export functions check the keys before they use the deps, so one set of deps serves all of them.
const deps = {
  runtime: fakeRuntime(),
  storage: createMemoryStorage({ configs: [testConfig()] }),
  familyId: FAMILY_ID,
} as never;

type Export = (deps: never, input: unknown) => Promise<unknown>;

const exportsOfKeys: [keyof typeof INPUT_KEYS, Export][] = [
  ["./sessions", sessionsExport as Export],
  ["./stored-sessions", storedSessionsExport as Export],
  ["./after-school", afterSchoolExport as Export],
  ["./activenow-billing-shape", activenowBillingShapeExport as Export],
  ["./activenow-ledger", activenowLedgerExport as Export],
  ["./edusky-billing-shape", eduskyBillingShapeExport as Export],
  ["./mondo-billing-shape", mondoBillingShapeExport as Export],
];

describe("input contracts of the exports", () => {
  it.each(exportsOfKeys)("%s names its permitted keys in the error for an unknown key", async (name, run) => {
    const permitted = INPUT_KEYS[name].length === 0 ? "none" : INPUT_KEYS[name].join(", ");
    await expect(run(deps, { zzUnknown: 1 })).rejects.toThrow(`Unknown input key(s): zzUnknown. Permitted keys: ${permitted}.`);
  });

  it.each([
    [{ child: "x", days: 7 }, "Unknown input key(s): child, days. Permitted keys: childId, from, to."],
    [{ child_id: "x" }, "Unknown input key(s): child_id. Permitted keys: childId, from, to."],
  ])("rejects the wrong keys of a calendar caller %j", async (input, message) => {
    await expect(storedSessionsExport(deps, input)).rejects.toThrow(message);
  });

  it("rejects a child name as childId and does not repeat it", async () => {
    for (const run of [
      () => storedSessionsExport(deps, { childId: "Child One" }),
      () => afterSchoolExport(deps, { childId: "Child One", day: "2026-10-27" }),
    ]) {
      const failure = (await run().catch((error: unknown) => error)) as Error;
      expect(failure.message).toBe(UNKNOWN_CHILD_MESSAGE);
      expect(failure.message).not.toContain("Child One");
    }
  });

  it("still accepts a childId from ./children", async () => {
    const result = await storedSessionsExport(deps, { childId: CHILD1 });
    expect(result.sessions).toEqual([]);
  });
});
