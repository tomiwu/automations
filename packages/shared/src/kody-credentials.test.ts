import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { stagePackage, stagedCredentialProblems, stagedUse } from "./staged-credentials.test-fixtures.ts";

const KODY_PACKAGES = ["activities-watch", "librus-watch", "payments-watch"];

/** Makes a small staged tree: `package.json` and one source file. */
function fakeTree(source: string, credentials: Record<string, unknown>): string {
  const dir = mkdtempSync(join(tmpdir(), "kody-fake-"));
  mkdirSync(join(dir, "src"));
  mkdirSync(join(dir, "vendor"));
  writeFileSync(join(dir, "src", "a.ts"), source);
  writeFileSync(join(dir, "package.json"), JSON.stringify({ kody: { credentials } }));
  return dir;
}

const goodNeed = { provider: "supabase", kind: "secret", supplier: "publisher", description: "Key of the project." };

describe("staged credential check (helper)", () => {
  it("accepts a literal call with a complete need", () => {
    expect(stagedCredentialProblems(fakeTree('await credential("supabase");', { supabase: goodNeed }))).toEqual([]);
  });

  it("reports an executable placeholder but not one in a comment", () => {
    const tree = fakeTree('// "{{secret:SUPABASE_KEY}}"\nconst a = "{{secret:SUPABASE_KEY}}";', {});
    expect(stagedCredentialProblems(tree)).toEqual(["executable placeholder src/a.ts: SUPABASE_KEY"]);
  });

  it("reports a call with a name that is not a literal", () => {
    const problems = stagedCredentialProblems(fakeTree("credential(name); credentials(`x`); credential.visitor(key);", {}));
    expect(problems).toHaveLength(3);
    expect(problems.every((problem) => problem.startsWith("credential call without a literal key"))).toBe(true);
  });

  it("finds the literal key of credentials() and credential.visitor()", () => {
    expect(stagedUse(fakeTree('credentials("a-b"); credential.visitor("c"); myCredential(x);', {})).keys).toEqual(["a-b", "c"]);
  });

  it("reports called keys that are not declared and declared needs that are not used", () => {
    const problems = stagedCredentialProblems(fakeTree('credential("one");', { two: goodNeed }));
    expect(problems).toEqual(["one is called but not declared in kody.credentials", "two is declared but the staged package does not use it"]);
  });

  it("reports a need with no provider, a bad provider, a bad kind, a bad supplier or no description", () => {
    const bad = { provider: "Supa_Base", kind: "oauth", supplier: "owner", description: " " };
    const problems = stagedCredentialProblems(fakeTree('credential("k");', { k: bad }));
    expect(problems).toHaveLength(4);
    const none = stagedCredentialProblems(fakeTree('credential("k");', { k: { description: "x" } }));
    expect(none).toHaveLength(3);
  });
});

describe("staged Kody packages", () => {
  it("leaves the entry files of a vendored package out, so a vendored credential call cannot reach another package", () => {
    const dir = stagePackage("activities-watch");
    expect(existsSync(join(dir, "vendor", "librus-watch", "src", "index.ts"))).toBe(true);
    expect(existsSync(join(dir, "vendor", "librus-watch", "src", "entry"))).toBe(false);
    expect(existsSync(join(dir, "src", "entry", "common.ts"))).toBe(true);
  });

  it.each(KODY_PACKAGES)("%s has no placeholder, only literal keys and complete needs", (name) => {
    expect(stagedCredentialProblems(stagePackage(name))).toEqual([]);
  });
});
