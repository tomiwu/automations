import { createMemoryStorage } from "@automations/librus-data";
import { exampleConfig, FAMILY_ID } from "@automations/librus-data/fixtures";
import { fakeRuntime, UNKNOWN_CHILD_MESSAGE } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { deploySmokeExport } from "./deploy-smoke.ts";
import { INPUT_KEYS } from "./input-contracts.ts";
import { previewPayments } from "./preview-payments.ts";
import { setDashboardReadJournal } from "./set-dashboard-read-journal.ts";
import { storedPaymentsExport } from "./stored-payments.ts";

// The export functions check the keys before they use the deps, so one set of deps serves all of them.
const deps = { runtime: fakeRuntime(), storage: createMemoryStorage({ configs: [exampleConfig()] }), familyId: FAMILY_ID } as never;

type Export = (deps: never, input: unknown) => Promise<unknown>;

const exportsOfKeys: [keyof typeof INPUT_KEYS, Export][] = [
  ["./stored-payments", storedPaymentsExport as Export],
  ["./preview-payments", previewPayments as Export],
  ["./deploy-smoke", deploySmokeExport as Export],
  ["./set-dashboard-read-journal", (_deps, input) => setDashboardReadJournal({} as never, input)],
];

describe("input contracts of the exports", () => {
  it.each(exportsOfKeys)("%s names its permitted keys in the error for an unknown key", async (name, run) => {
    const permitted = INPUT_KEYS[name].length === 0 ? "none" : INPUT_KEYS[name].join(", ");
    await expect(run(deps, { zzUnknown: 1 })).rejects.toThrow(`Unknown input key(s): zzUnknown. Permitted keys: ${permitted}.`);
  });

  it.each([
    [{ child: "x", days: 7 }, "Unknown input key(s): child, days. Permitted keys: childId, month."],
    [{ child_id: "x" }, "Unknown input key(s): child_id. Permitted keys: childId, month."],
  ])("rejects the wrong keys of a calendar caller %j", async (input, message) => {
    await expect(storedPaymentsExport(deps, input)).rejects.toThrow(message);
  });

  it("rejects a child name as childId and does not repeat it", async () => {
    const failure = (await storedPaymentsExport(deps, { childId: "Child One" }).catch((error: unknown) => error)) as Error;
    expect(failure.message).toBe(UNKNOWN_CHILD_MESSAGE);
    expect(failure.message).not.toContain("Child One");
  });
});
