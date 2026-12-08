import { describe, expect, it } from "vitest";
import { GROK_CURSOR_MODEL, loadConfig, parseModels, repoNameOf } from "./config.ts";

describe("loadConfig", () => {
  it("uses the defaults", () => {
    const c = loadConfig({}, "/work/example-repo", "/prompts");
    expect(c.label).toBe("Sandcastle");
    expect(c.models).toEqual([
      { provider: "claude", model: "claude-sonnet-5-5" },
      { provider: "cursor", model: "composer-2.5" },
      { provider: "cursor", model: GROK_CURSOR_MODEL },
    ]);
    expect(c.logDir).toBe("/workspace/loops/example-repo");
    expect(c.state).toMatchObject({ dir: "/workspace/example-repo-state", status: "/workspace/example-repo-state/loop.status.json" });
    expect(c.requiredChecks).toEqual(["build", "sql", "secrets"]);
    expect(c.checks).toContain("npm run crap");
    expect(c.sort).toEqual(["priority", "number"]);
    expect(c.repo).toBeUndefined();
    expect(c.image).toBeUndefined();
    expect(c.maxIterations).toBe(10);
    expect(c.promptDir).toBe("/prompts");
    expect(c.sandboxReady).toBe("npm ci --no-audit --no-fund && if [ -f scripts/install-hooks.sh ]; then bash scripts/install-hooks.sh; fi");
    expect(c.sandboxReady).not.toContain("|| true");
    expect(c).toMatchObject({ gh: "gh", git: "git", checksLock: undefined, ciLogFilter: undefined, doctor: "/doctor.sh", ciRerun: true });
    expect(c.retryDelaysMs).toEqual([5000, 15000, 45000, 90000]);
    expect(c.retryTransient).toHaveLength(8);
  });

  it("reads LOOP_STATE_DIR and LOOP_REQUIRED_CHECKS", () => {
    const c = loadConfig({ LOOP_STATE_DIR: "/state/x", LOOP_REQUIRED_CHECKS: "ci, lint" }, "/w/r", "/p");
    expect(c.state.pid).toBe("/state/x/loop.pid");
    expect(c.state.webhook).toBe("/state/x/webhook.env");
    expect(c.requiredChecks).toEqual(["ci", "lint"]);
    expect(loadConfig({ LOOP_WEBHOOK_FILE: "/secrets/hook.env" }, "/w/r", "/p").state.webhook).toBe("/secrets/hook.env");
  });

  it("adds the LOOP_RETRY_TRANSIENT pattern", () => {
    const c = loadConfig({ LOOP_RETRY_TRANSIENT: "proxy busy" }, "/w/r", "/p");
    expect(c.retryTransient).toHaveLength(9);
    expect(c.retryTransient.at(-1)!.test("Proxy Busy")).toBe(true);
  });

  it("reads the repo-specific settings (e1003 deliberate differences)", () => {
    const c = loadConfig({
      LOOP_SANDBOX_READY: "cargo build --all-targets", LOOP_GH: "/workspace/bin/ghx", LOOP_GIT: "/workspace/bin/gitx",
      LOOP_RETRY_DELAYS: "1,2", LOOP_CHECKS_LOCK: "/tmp/esphome-compile.lock", LOOP_CI_LOG_FILTER: "grep -v Downloading",
      LOOP_DOCTOR: "/custom/doctor.sh", LOOP_CI_RERUN: "0",
    }, "/w/r", "/p/prompts");
    expect(c).toMatchObject({
      sandboxReady: "cargo build --all-targets", gh: "/workspace/bin/ghx", git: "/workspace/bin/gitx", retryDelaysMs: [1000, 2000],
      checksLock: "/tmp/esphome-compile.lock", ciLogFilter: "grep -v Downloading", doctor: "/custom/doctor.sh", ciRerun: false,
    });
  });

  it("reads the idle settings", () => {
    expect(loadConfig({}, "/w/r", "/p")).toMatchObject({ idle: "groom", idleMs: 1_800_000, triageLabel: "needs-triage", denylistFile: undefined });
    expect(loadConfig({ LOOP_IDLE: "stop", LOOP_IDLE_MINUTES: "5", LOOP_TRIAGE_LABEL: "proposal", LOOP_DENYLIST_FILE: "/d" }, "/w/r", "/p"))
      .toMatchObject({ idle: "stop", idleMs: 300_000, triageLabel: "proposal", denylistFile: "/d" });
    expect(() => loadConfig({ LOOP_IDLE: "sleep" }, "/w/r", "/p")).toThrow("LOOP_IDLE");
  });

  it("turns off the hook and the doctor with an empty value", () => {
    const c = loadConfig({ LOOP_SANDBOX_READY: "", LOOP_DOCTOR: "" }, "/w/r", "/p/prompts");
    expect(c.sandboxReady).toBe("");
    expect(c.doctor).toBe("");
  });

  it("reads the environment", () => {
    const c = loadConfig({
      LOOP_REPO: "example-owner/example-repo", LOOP_LABEL: "Ralph", LOOP_MODELS: "cursor:composer-2.5",
      LOOP_LOG_DIR: "/tmp/logs", LOOP_CHECKS: "make check", LOOP_IMAGE: "example-image", LOOP_SORT: "-number",
      MAX_ITERATIONS: "2", SKIP_ISSUES: "4,5", LOOP_PROMPT_DIR: "/custom",
    }, "/work/other", "/prompts");
    expect(c).toMatchObject({
      repo: "example-owner/example-repo", repoName: "example-repo", label: "Ralph", logDir: "/tmp/logs",
      checks: "make check", image: "example-image", sort: ["-number"], maxIterations: 2, promptDir: "/custom",
      models: [{ provider: "cursor", model: "composer-2.5" }],
    });
    expect([...c.skip]).toEqual([4, 5]);
  });

  it("falls back for a bad number", () => {
    expect(loadConfig({ MAX_ITERATIONS: "many" }, "/w/r", "/p").maxIterations).toBe(10);
  });
});

describe("parseModels", () => {
  it("keeps colons in the model name", () => {
    expect(parseModels("claude:a:b")).toEqual([{ provider: "claude", model: "a:b" }]);
  });

  it("rejects bad entries", () => {
    expect(() => parseModels("gpt:x")).toThrow("Bad LOOP_MODELS entry");
    expect(() => parseModels("claude")).toThrow("Bad LOOP_MODELS entry");
    expect(() => parseModels(" , ")).toThrow("no model");
  });
});

describe("repoNameOf", () => {
  it("takes the last path part", () => {
    expect(repoNameOf("owner/name", "/x")).toBe("name");
    expect(repoNameOf(undefined, "/x/dir/")).toBe("dir");
    expect(repoNameOf(undefined, "/")).toBe("repo");
  });
});
