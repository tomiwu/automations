import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { checkJobSignatures, jobEntriesOf, KODY_JOB_SIGNATURE } from "./job-signature.ts";

// Kody refused to publish `librus-watch` because `input: Record<string, never>` is not assignable to the Kody job
// signature (#335). This test loads every job entry of `kody.jobs` and checks the default export against that signature.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const packagesDir = join(root, "packages");

describe("the job entries of the packages", () => {
  const entries = jobEntriesOf(packagesDir);

  it("lists the five known job entries", () => {
    expect(entries.map((entry) => `${entry.pkg} ${entry.job}`)).toEqual([
      "activities-watch scheduled-check",
      "librus-watch scheduled-check",
      "librus-watch login-recovery",
      "payments-watch scheduled-check",
      "payments-watch scheduled-smoke",
    ]);
  });

  it(`are assignable to ${KODY_JOB_SIGNATURE}`, () => {
    expect(checkJobSignatures(root, entries)).toEqual([]);
  }, 120_000);
});

describe("the job signature check", () => {
  const dirs: string[] = [];
  afterAll(() => dirs.forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  function fixture(entrySource: string) {
    const dir = mkdtempSync(join(tmpdir(), "job-signature-"));
    dirs.push(dir);
    mkdirSync(join(dir, "pkg-one", "src"), { recursive: true });
    writeFileSync(join(dir, "pkg-one", "src", "job.ts"), entrySource);
    const jobs = { "check-one": { entry: "./src/job.ts" } };
    writeFileSync(join(dir, "pkg-one", "package.json"), JSON.stringify({ kody: { jobs } }));
    mkdirSync(join(dir, "no-manifest"));
    return dir;
  }

  it("skips a directory without package.json", () => {
    expect(jobEntriesOf(fixture("export default function a() {}")).map((entry) => entry.pkg)).toEqual(["pkg-one"]);
  });

  it("fails for a job whose input type is Record<string, never>", () => {
    const dir = fixture("export default function job(input: Record<string, never> = {}) { return input; }");
    const failures = checkJobSignatures(root, jobEntriesOf(dir));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toMatch(/^pkg-one check-one: .*not assignable/s);
  }, 60_000);

  it("passes for a job whose input type is Record<string, unknown>", () => {
    const dir = fixture("export default async function job(input: Record<string, unknown> = {}) { return input; }");
    expect(checkJobSignatures(root, jobEntriesOf(dir))).toEqual([]);
  }, 60_000);
});
