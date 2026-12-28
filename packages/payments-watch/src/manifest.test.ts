import { afterAll, describe, expect, it } from "vitest";
import { removeStaged, stageKodyPackage, stagedCredentialProblems } from "../../shared/src/kody-staged.test-fixtures.ts";

// The staged tree of kody-stage holds `src/` and `vendor/` (the shared code and the workspace packages that it vendors).
const staged = stageKodyPackage("payments-watch");
afterAll(() => removeStaged(staged));

describe("Kody manifest of payments-watch", () => {
  it("has no executable {{secret:...}} placeholder, and every credential call uses a literal key that the manifest declares", () => {
    expect(stagedCredentialProblems(staged)).toEqual([]);
  });

  it("declares the credentials supabase and telegram-bot, each bound to its provider with a publisher supplier", () => {
    expect(Object.fromEntries(Object.entries(staged.manifest.kody.credentials ?? {}).map(([name, need]) => [name, [need.provider, need.kind, need.supplier]]))).toEqual({
      supabase: ["supabase", "secret", "publisher"],
      "telegram-bot": ["telegram-bot", "url", "publisher"],
    });
  });
});
