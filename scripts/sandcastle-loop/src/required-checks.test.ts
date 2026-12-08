import { describe, expect, it } from "vitest";
import { ciState, mergePlan, parseJobs, parseRequired, requiredState, type Job } from "./required-checks.ts";

const SHA = "0123456789abcdef0123456789abcdef01234567";
const URL = "https://example.com/owner/example/pull/1";
const required = ["build", "sql", "secrets"];
const job = (name: string, status = "completed", conclusion: string | null = "success"): Job => ({ name, status, conclusion });
const green = [job("build"), job("sql"), job("secrets")];

describe("parseRequired", () => {
  it("splits and trims the names", () => {
    expect(parseRequired(" build, sql ,secrets")).toEqual(["build", "sql", "secrets"]);
  });
  it("refuses an empty list", () => {
    expect(() => parseRequired(" , ")).toThrow("no check name");
  });
});

describe("parseJobs", () => {
  it("reads a JSON array, an empty text and refuses other text", () => {
    expect(parseJobs('[{"name":"build","status":"completed","conclusion":"success"}]')).toEqual([job("build")]);
    expect(parseJobs("")).toEqual([]);
    expect(parseJobs("{}")).toBeUndefined();
    expect(parseJobs("not json")).toBeUndefined();
  });
});

describe("requiredState", () => {
  it("is none without jobs", () => {
    expect(requiredState([], required)).toBe("none");
  });
  it("is success when every required job is success", () => {
    expect(requiredState(green, required)).toBe("success");
  });
  it("allows a skipped job", () => {
    expect(requiredState([job("build"), job("sql", "completed", "skipped"), job("secrets")], required)).toBe("success");
  });
  it("ignores a failed job that is not required", () => {
    expect(requiredState([...green, job("image", "completed", "failure")], required)).toBe("success");
  });
  it("is failure when a required job fails, also while others run", () => {
    expect(requiredState([job("build", "completed", "failure"), job("sql", "in_progress", null)], required)).toBe("failure");
    expect(requiredState([...green.slice(0, 2), job("secrets", "completed", "cancelled")], required)).toBe("failure");
  });
  it("is pending while a required job runs or did not report", () => {
    expect(requiredState([job("build"), job("sql", "in_progress", null), job("secrets")], required)).toBe("pending");
    expect(requiredState([job("build"), job("sql")], required)).toBe("pending");
    expect(requiredState([job("other")], required)).toBe("pending");
  });
});

describe("ciState", () => {
  it("is pending without a SHA or while the jobs are not readable", () => {
    expect(ciState("", 1, green, required)).toBe("pending");
    expect(ciState(SHA, 2, [], required)).toBe("pending");
  });
  it("is none without a workflow run", () => {
    expect(ciState(SHA, 0, [], required)).toBe("none");
  });
  it("uses the required jobs otherwise", () => {
    expect(ciState(SHA, 1, green, required)).toBe("success");
  });
});

describe("mergePlan", () => {
  it("binds the squash merge to the head SHA", () => {
    expect(mergePlan(URL, SHA, green, required)).toEqual({
      ok: true,
      args: ["pr", "merge", URL, "--squash", "--delete-branch", "--match-head-commit", SHA],
    });
  });
  it("refuses when a required check is not success", () => {
    expect(mergePlan(URL, SHA, [job("build"), job("sql", "completed", "failure"), job("secrets")], required))
      .toEqual({ ok: false, reason: `required checks are failure on ${SHA}` });
    expect(mergePlan(URL, SHA, [job("build"), job("sql")], required)).toMatchObject({ ok: false });
    expect(mergePlan(URL, SHA, [], required)).toMatchObject({ ok: false });
  });
  it("refuses without a full head SHA", () => {
    expect(mergePlan(URL, "abc123", green, required)).toEqual({ ok: false, reason: "no full head SHA" });
    expect(mergePlan(URL, "", green, required)).toMatchObject({ ok: false });
  });
});
