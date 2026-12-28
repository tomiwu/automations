import { afterAll, describe, expect, it } from "vitest";
import { removeStaged, stageKodyPackage, stagedCredentialProblems } from "../../shared/src/kody-staged.test-fixtures.ts";

// The staged tree of kody-stage holds `src/` and `vendor/` (the shared code and the workspace packages that it vendors).
const staged = stageKodyPackage("librus-watch");
afterAll(() => removeStaged(staged));

describe("Kody manifest of librus-watch", () => {
  it("has no executable {{secret:...}} placeholder, and every credential call uses a literal key that the manifest declares", () => {
    expect(stagedCredentialProblems(staged)).toEqual([]);
  });

  it("declares the credentials supabase and telegram-bot, each bound to its provider with a publisher supplier", () => {
    expect(Object.fromEntries(Object.entries(staged.manifest.kody.credentials ?? {}).map(([name, need]) => [name, [need.provider, need.kind, need.supplier]]))).toEqual({
      supabase: ["supabase", "secret", "publisher"],
      "telegram-bot": ["telegram-bot", "url", "publisher"],
    });
  });

  it("declares the webhook telegram (ack, url-secret) and the Kody dependency on payments-watch, which the entry imports", () => {
    const manifest = staged.manifest as { dependencies?: Record<string, string>; kody: { webhooks?: unknown; dependencies?: Record<string, string> } };
    const { kody } = manifest;
    expect(kody.webhooks).toEqual([{ name: "telegram", export: "./telegram", responseMode: "ack", verification: { type: "url-secret" } }]);
    expect(kody.dependencies?.["@tomiwu/payments-watch"]).toBe("*");
    expect(Object.keys(manifest.dependencies ?? {})).not.toContain("@tomiwu/payments-watch");
  });
});
