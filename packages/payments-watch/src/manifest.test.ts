import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { stagePackage, stagedCredentialProblems, stagedUse } from "../../shared/src/staged-credentials.test-fixtures.ts";

type Need = { provider: string; kind: string; supplier: string; description: string };
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as { kody: { credentials: Record<string, Need> } };
const staged = stagePackage("payments-watch");

describe("Kody manifest of payments-watch", () => {
  it("declares the needs supabase and telegram-bot, each with a provider, a kind and the supplier publisher", () => {
    const shape = Object.fromEntries(Object.entries(manifest.kody.credentials).map(([key, { provider, kind, supplier }]) => [key, { provider, kind, supplier }]));
    expect(shape).toEqual({
      supabase: { provider: "supabase", kind: "secret", supplier: "publisher" },
      "telegram-bot": { provider: "telegram-bot", kind: "url", supplier: "publisher" },
    });
  });

  it("has no executable placeholder, only literal credential keys, and every need is used (staged tree)", () => {
    expect(stagedCredentialProblems(staged)).toEqual([]);
    expect(stagedUse(staged).keys).toEqual(["supabase", "telegram-bot"]);
  });
});
