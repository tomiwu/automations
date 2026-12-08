import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { hermeticEnv, waitForExit, type Hermetic } from "./test-env.ts";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const scriptsDir = join(root, "..");
const tsx = join(root, "..", "..", "node_modules", ".bin", "tsx");
const FAKE_TOKEN = "sk-ant-FAKE0123456789abcdef";
const FAKE_PLAIN = "fake-plain-secret-value-42";
const dirs: string[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "loop-secrets-"));
  dirs.push(dir);
  return dir;
}

function executable(path: string, body: string): void {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
}

/** A hermetic environment whose stub directory is `dir` (the stubs of the test) plus links to real programs. */
function linked(dir: string, real: string[] = []): Record<string, string> {
  const box = hermeticEnv({}, { real });
  boxes.push(box);
  return { ...box.env, PATH: `${dir}:${box.env.PATH}` };
}

const boxes: Hermetic[] = [];

afterEach(() => {
  boxes.splice(0).forEach((box) => box.cleanup());
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe("redact-filter with a failing podman", () => {
  it("writes [REDACTED] and not the secret values to the log", () => {
    const dir = tempDir();
    executable(join(dir, "podman"), `echo "podman run -e CLAUDE_CODE_OAUTH_TOKEN=$FAKE_OAUTH -e OTHER=$FAKE_PLAIN image" >&2\nexit 125`);
    const envFile = join(dir, "fake.env");
    writeFileSync(envFile, `SOME_VALUE=${FAKE_PLAIN}\n`);
    const log = join(dir, "run.log");
    const result = spawnSync(
      "bash",
      ["-c", `podman run image 2>&1 | "${tsx}" "${join(root, "redact-filter.mts")}" > "${log}"`],
      {
        env: { ...linked(dir, ["node"]), FAKE_OAUTH: FAKE_TOKEN, FAKE_PLAIN, REDACT_ENV_FILE: envFile },
        encoding: "utf8",
      },
    );
    expect(result.status).toBe(0);
    const text = readFileSync(log, "utf8");
    expect(text).toContain("[REDACTED]");
    expect(text).not.toContain(FAKE_TOKEN);
    expect(text).not.toContain(FAKE_PLAIN);
  });
});

describe("redact-filter with the webhook file", () => {
  it("masks the webhook URL and key of LOOP_WEBHOOK_FILE", () => {
    const dir = tempDir();
    const hookFile = join(dir, "webhook.env");
    writeFileSync(hookFile, "LOOP_WEBHOOK_URL=https://hooks.example.com/fake-path-77\nLOOP_WEBHOOK_KEY=fake-webhook-key-5551234\n");
    const result = spawnSync(tsx, [join(root, "redact-filter.mts")], {
      env: { ...linked(dir, ["node"]), LOOP_WEBHOOK_FILE: hookFile, REDACT_ENV_FILE: join(dir, "none.env") },
      input: "post https://hooks.example.com/fake-path-77 key fake-webhook-key-5551234\n",
      encoding: "utf8",
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`post ${"[REDACTED]"} key ${"[REDACTED]"}\n`);
  });
});

describe("check-no-secrets.sh", () => {
  const script = join(root, "check-no-secrets.sh");

  it("fails on a log with a token and prints no token value", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "bad.log"), `run -e CLAUDE_CODE_OAUTH_TOKEN=${FAKE_PLAIN}\ntoken ${FAKE_TOKEN}\n`);
    const result = spawnSync(script, [dir], { encoding: "utf8" });
    expect(result.status).toBe(1);
    expect(result.stdout).toContain(join(dir, "bad.log"));
    expect(result.stdout).toContain("2 match");
    const output = result.stdout + result.stderr;
    expect(output).not.toContain(FAKE_TOKEN);
    expect(output).not.toContain(FAKE_PLAIN);
  });

  it("passes on a clean log and on a redacted log", () => {
    const dir = tempDir();
    writeFileSync(join(dir, "clean.log"), "Iteration 1\nCLAUDE_CODE_OAUTH_TOKEN=[REDACTED]\n");
    const result = spawnSync(script, [dir], { encoding: "utf8" });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe("");
  });

  it("needs a directory argument", () => {
    expect(spawnSync(script, [], { encoding: "utf8" }).status).not.toBe(0);
  });
});

// The start script runs the loop in the background. Wait until it ends, so the temp dir can go.
function waitForLoop(stateDir: string): void {
  const pidFile = join(stateDir, "loop.pid");
  if (existsSync(pidFile)) waitForExit(Number(readFileSync(pidFile, "utf8")));
}

describe("sandcastle-loop.sh", () => {
  function start(doctor: string, installHooks = "", extraEnv: Record<string, string> = {}) {
    const dir = tempDir();
    const logDir = join(dir, "logs");
    const stateDir = join(dir, "state");
    const marker = join(dir, "npx-called");
    executable(join(dir, "npx"), `echo "GH_TOKEN=$GH_TOKEN" >"${dir}/npx-env"; touch "${marker}"; exit 0`);
    executable(join(dir, "doctor"), doctor);
    const result = spawnSync(join(scriptsDir, "sandcastle-loop.sh"), [], {
      env: {
        ...linked(dir), LOOP_REPO: "owner/example", LOOP_LOG_DIR: logDir, LOOP_STATE_DIR: stateDir,
        LOOP_ENV_FILE: join(dir, "missing.env"), LOOP_DOCTOR: join(dir, "doctor"), LOOP_INSTALL_HOOKS: installHooks, ...extraEnv,
      },
      encoding: "utf8",
    });
    waitForLoop(stateDir);
    return { result, logDir, stateDir, marker, dir };
  }

  it("creates the log file with mode 600", () => {
    const { result, logDir } = start("exit 0");
    expect(result.status).toBe(0);
    const logs = readdirSync(logDir).filter((f) => /^\d{8}-\d{4}\.log$/.test(f));
    expect(logs).toHaveLength(1);
    expect((statSync(join(logDir, logs[0]!)).mode & 0o777).toString(8)).toBe("600");
    expect(existsSync(join(logDir, "current.log"))).toBe(true);
  });

  it("keeps the pid, lock and status files in the state directory, not in the log directory", () => {
    const { result, logDir, stateDir } = start("exit 0");
    expect(result.status).toBe(0);
    expect(readdirSync(stateDir).sort()).toEqual(["loop.lock", "loop.pid", "loop.status.json"]);
    expect(readdirSync(logDir).filter((f) => /^loop\./.test(f))).toEqual([]);
    expect(Number(readFileSync(join(stateDir, "loop.pid"), "utf8"))).toBeGreaterThan(0);
    const status = JSON.parse(readFileSync(join(stateDir, "loop.status.json"), "utf8"));
    expect(status).toMatchObject({ repo: "owner/example", state: "starting" });
    expect(status.last_progress_at).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);
    expect((statSync(stateDir).mode & 0o777).toString(8)).toBe("700");
  });

  it("removes the GH_TOKEN of the box and loads the project PAT from the env file", () => {
    const dir = tempDir();
    const envFile = join(dir, "project.env");
    writeFileSync(envFile, `OTHER_KEY=other-value-1\nGH_TOKEN="github_pat_FAKEPROJECT0123"\n`);
    const { dir: runDir } = start("exit 0", "", { LOOP_ENV_FILE: envFile, GH_TOKEN: "ghp_FAKEBOXTOKEN0123" });
    expect(readFileSync(join(runDir, "npx-env"), "utf8").trim()).toBe("GH_TOKEN=github_pat_FAKEPROJECT0123");
  });

  it("starts the loop without GH_TOKEN when the env file has no project PAT", () => {
    const { result, dir } = start("exit 0", "", { GH_TOKEN: "ghp_FAKEBOXTOKEN0123" });
    expect(result.status).toBe(0);
    expect(result.stderr).toContain("no GH_TOKEN (project PAT)");
    expect(readFileSync(join(dir, "npx-env"), "utf8").trim()).toBe("GH_TOKEN=");
  });

  it("installs the git hooks before the loop starts", () => {
    const { result, dir, marker } = start("exit 0", 'touch "$LOOP_LOG_DIR/../hooks-installed"');
    expect(result.status).toBe(0);
    expect(existsSync(join(dir, "hooks-installed"))).toBe(true);
    expect(existsSync(marker)).toBe(true);
  });

  it("does not start the loop when the hook install fails", () => {
    const { result, stateDir, marker } = start("exit 0", "exit 1");
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("The hook install failed. The loop does not start.");
    expect(existsSync(join(stateDir, "loop.pid"))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });

  it("uses scripts/install-hooks.sh of the checkout when LOOP_INSTALL_HOOKS is not set", () => {
    const script = readFileSync(join(scriptsDir, "sandcastle-loop.sh"), "utf8");
    expect(script).toContain('[ -f scripts/install-hooks.sh ]');
    expect(script).toContain('LOOP_INSTALL_HOOKS="bash scripts/install-hooks.sh"');
  });

  it("does not start the loop when the doctor fails", () => {
    const { result, stateDir, marker } = start('echo "DOCTOR FAIL: podman info -> fix: podman system migrate"; exit 1');
    expect(result.status).toBe(1);
    expect(result.stdout).toContain("DOCTOR FAIL: podman info");
    expect(result.stderr).toContain("The doctor failed. The loop does not start.");
    expect(existsSync(join(stateDir, "loop.pid"))).toBe(false);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("main.mts", () => {
  const main = readFileSync(join(root, "main.mts"), "utf8");

  it("merges only with --match-head-commit through mergePlan, and keeps its state files outside /tmp", () => {
    expect(main).toContain("mergePlan(");
    expect(main).not.toContain('"--delete-branch"]');
    expect(main).toContain("config.state.status");
    expect(main).not.toMatch(/\/tmp\/[a-z-]*loop[a-z.-]*(pid|lock|status)/);
  });

  it("has no `|| true` in the sandbox-ready hook and runs the doctor before the agents", () => {
    expect(main).not.toContain("|| true");
    expect(main.indexOf("preflight(")).toBeLessThan(main.indexOf("createSandbox("));
  });
});
