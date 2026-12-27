import { execFileSync } from "node:child_process";
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
let work: string;

const stage = (pkgDir: string, name: string): string => {
  const out = join(work, name);
  execFileSync("node", [join(repoRoot, "tools/kody-stage/stage.mjs"), pkgDir, out], { stdio: "pipe" });
  return out;
};

const idOf = (out: string): string => /DEPLOYMENT_ID = "([^"]+)"/.exec(readFileSync(join(out, "src/deployment-id.ts"), "utf8"))?.[1] ?? "";

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "stage-deployment-id-"));
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("the deployment identifier of the staged package", () => {
  it("is a content hash that stays the same for the same package", () => {
    const first = idOf(stage(join(repoRoot, "packages/activities-watch"), "one"));
    const second = idOf(stage(join(repoRoot, "packages/activities-watch"), "two"));
    expect(first).toMatch(/^[0-9a-f]{16}$/);
    expect(second).toBe(first);
  });

  it("changes when one file of the package changes", () => {
    const copy = join(work, "copy");
    cpSync(join(repoRoot, "packages/activities-watch"), copy, { recursive: true, filter: (path) => !path.includes("node_modules") });
    const same = idOf(stage(copy, "copy-out-1"));
    appendFileSync(join(copy, "src/money.ts"), "\n// changed\n");
    expect(idOf(stage(copy, "copy-out-2"))).not.toBe(same);
  });

  it("leaves the demo, its fixture and the test files out of the staged tree", () => {
    const out = stage(join(repoRoot, "packages/activities-watch"), "three");
    expect(existsSync(join(out, "src/ledger-pause-demo.ts"))).toBe(false);
    expect(existsSync(join(out, "src/fixtures/ledger-pause-diagnostics.json"))).toBe(false);
    expect(existsSync(join(out, "src/ledger-pause.test.ts"))).toBe(false);
  });
});
