import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { removeStaged, needProblems, stageKodyPackage, stagedCredentialProblems } from "./kody-staged.test-fixtures.ts";

const packagesDir = new URL("../../", import.meta.url).pathname;

const kodyPackages = readdirSync(packagesDir).filter((name) => {
  try {
    return Boolean(JSON.parse(readFileSync(join(packagesDir, name, "package.json"), "utf8")).kody);
  } catch {
    return false;
  }
});

const expectedNeeds: Record<string, string[]> = {
  "activities-watch": ["supabase"],
  "librus-watch": ["supabase", "telegram-bot"],
  "payments-watch": ["supabase", "telegram-bot"],
};

describe("kody.credentials of the staged packages", () => {
  it("finds the deployed packages", () => {
    expect(kodyPackages).toEqual(expect.arrayContaining(Object.keys(expectedNeeds)));
  });

  describe.each(kodyPackages)("%s", (name) => {
    const staged = stageKodyPackage(name);
    afterAll(() => removeStaged(staged));

    it("has no problem with its credentials (placeholders, literal keys, declared and used needs)", () => {
      expect(stagedCredentialProblems(staged)).toEqual([]);
    });

    it("declares the expected needs", () => {
      expect(Object.keys(staged.manifest.kody.credentials ?? {}).sort()).toEqual(expectedNeeds[name]);
    });
  });
});

describe("the staged credential check", () => {
  const good = { provider: "supabase", kind: "secret", supplier: "publisher", description: "Example." };
  const manifest = (credentials: Record<string, object>) => ({ dir: "", manifest: { kody: { credentials } }, lines: [] as string[] });

  it("finds an executable placeholder", () => {
    const staged = { ...manifest({}), lines: ['const key = "{{secret:SUPABASE_KEY}}";'] };
    expect(stagedCredentialProblems(staged)).toEqual(["executable placeholder {{secret:SUPABASE_KEY}}"]);
  });

  it("finds a call without a literal key, an undeclared need and an unused need", () => {
    const staged = { ...manifest({ unused: good }), lines: ["await credential(name);", 'await credential("other");', 'await credentials("x"); await credential.visitor(v);'] };
    expect(stagedCredentialProblems(staged)).toEqual(["2 credential call(s) without a literal key", "other: not declared", "x: not declared", "unused: declared but not used"]);
  });

  it("finds a need that Kody cannot bind", () => {
    expect(needProblems("a", { ...good, provider: "Supabase" })).toHaveLength(1);
    expect(needProblems("a", { ...good, provider: undefined })).toHaveLength(1);
    expect(needProblems("a", { ...good, kind: undefined })).toHaveLength(1);
    expect(needProblems("a", { ...good, kind: "oauth" })).toHaveLength(1);
    expect(needProblems("a", { ...good, supplier: "owner" })).toHaveLength(1);
    expect(needProblems("a", { ...good, description: " " })).toHaveLength(1);
    expect(needProblems("a", good)).toEqual([]);
  });
});
