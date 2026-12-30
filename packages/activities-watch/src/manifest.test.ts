import { existsSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeStaged, stageKodyPackage, stagedCredentialProblems } from "../../shared/src/kody-staged.test-fixtures.ts";

// The staged tree of kody-stage holds `src/` and `vendor/` (the shared code and the workspace packages that it vendors).
const staged = stageKodyPackage("activities-watch");
afterAll(() => removeStaged(staged));

describe("Kody manifest of activities-watch", () => {
  it("has no executable {{secret:...}} placeholder, and every credential call uses a literal key that the manifest declares", () => {
    expect(stagedCredentialProblems(staged)).toEqual([]);
  });

  it("declares the credential supabase only, each bound to its provider with a publisher supplier", () => {
    expect(Object.fromEntries(Object.entries(staged.manifest.kody.credentials ?? {}).map(([name, need]) => [name, [need.provider, need.kind, need.supplier]]))).toEqual({
      supabase: ["supabase", "secret", "publisher"],
    });
  });

  it("starts scheduled-check at minute 40, ten minutes after librus-watch, so the two jobs do not start in the same minute", () => {
    expect(staged.manifest.kody.jobs?.["scheduled-check"]?.schedule).toEqual({ type: "cron", expression: "40 4,12 * * *" });
  });

  it("does not vendor the job entries of librus-watch (they call credential(\"telegram-bot\"), which this package does not declare)", () => {
    expect(existsSync(join(staged.dir, "vendor", "librus-watch", "src", "index.ts"))).toBe(true);
    expect(existsSync(join(staged.dir, "vendor", "librus-watch", "src", "entry"))).toBe(false);
  });
});
