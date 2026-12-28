import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";

// Tests of scripts/hooks/pre-push. Each test uses a throwaway repository and a bare repository on the disk as its remote.
// The scripts/ci-local.sh of the throwaway repository is a stub (it fails without --light), or the real script with fake commands.
// The real suite does not run and nothing uses the network.
const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const dirs: string[] = [];
afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

const baseEnv = {
  PATH: process.env.PATH ?? "",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_SYSTEM: "/dev/null",
  GIT_AUTHOR_NAME: "Test Author",
  GIT_AUTHOR_EMAIL: "author@example.com",
  GIT_COMMITTER_NAME: "Test Author",
  GIT_COMMITTER_EMAIL: "author@example.com",
};

// The stub records the commit and the number of changed files of its checkout. Its exit code comes from a file.
const STUB = `#!/usr/bin/env bash
[ "\${1:-}" = "--light" ] || { echo "stub ci-local: the hook must run the light mode" >&2; exit 64; }
echo "$(git rev-parse HEAD) $(git status --porcelain | wc -l)" >> "$STUB_CALLS"
echo "stub ci-local report"
exit "$(cat "$STUB_RESULT")"
`;

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "pre-push-"));
  dirs.push(dir);
  return dir;
}

interface Fixture {
  repo: string;
  remote: string;
  env: Record<string, string>;
  git: (...args: string[]) => string;
  head: () => string;
  /** Commits the staged changes. No hook runs. */
  commitNoHooks: (...args: string[]) => string;
  /** Writes the file, commits it and returns the new commit. No hook runs. */
  commit: (file: string, text: string) => string;
  push: (...args: string[]) => { status: number | null; out: string };
  setResult: (exitCode: number) => void;
  calls: () => string[];
  remoteSha: (branch: string) => string;
}

function write(repo: string, file: string, text: string, mode = 0o644): void {
  mkdirSync(dirname(join(repo, file)), { recursive: true });
  writeFileSync(join(repo, file), text);
  chmodSync(join(repo, file), mode);
}

/** A repository with a stub ci-local, the pre-push hook of this checkout and a bare remote. */
function fixture(hooksPath = join(root, "scripts", "hooks")): Fixture {
  const dir = temp();
  const repo = join(dir, "repo");
  const remote = join(dir, "remote.git");
  const env = { ...baseEnv, STUB_CALLS: join(dir, "calls.log"), STUB_RESULT: join(dir, "result"), TMPDIR: dir };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
  const head = () => git("rev-parse", "HEAD");
  const commitNoHooks = (...args: string[]) => git("-c", "core.hooksPath=/dev/null", "commit", "-q", ...args);
  const commit = (file: string, text: string) => {
    write(repo, file, text, file.startsWith("scripts/") ? 0o755 : 0o644);
    git("add", "-A");
    commitNoHooks("-m", `change ${file}`);
    return head();
  };
  const setResult = (exitCode: number) => writeFileSync(env.STUB_RESULT, `${exitCode}\n`);
  mkdirSync(repo);
  execFileSync("git", ["init", "-q", "--bare", remote], { env });
  git("init", "-q", "-b", "feature");
  git("remote", "add", "origin", remote);
  commit("scripts/ci-local.sh", STUB);
  git("config", "core.hooksPath", hooksPath);
  setResult(0);
  return {
    repo,
    remote,
    env,
    git,
    head,
    commitNoHooks,
    commit,
    setResult,
    push: (...args) => {
      const result = spawnSync("git", ["push", ...args], { cwd: repo, env, encoding: "utf8" });
      return { status: result.status, out: result.stdout + result.stderr };
    },
    calls: () => (existsSync(env.STUB_CALLS) ? readFileSync(env.STUB_CALLS, "utf8").trim().split("\n") : []),
    remoteSha: (branch) => spawnSync("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: remote, env, encoding: "utf8" }).stdout.trim(),
  };
}

describe("scripts/hooks/pre-push", () => {
  it("stops the push when ci-local is red", () => {
    const f = fixture();
    f.setResult(1);
    const sha = f.head();

    const result = f.push("origin", "feature");
    expect(result.status).not.toBe(0);
    expect(result.out).toContain("stub ci-local report");
    expect(result.out).toContain(`pre-push: FAILED the light check is red on ${sha}`);
    expect(result.out).toContain("--no-verify is not allowed");
    expect(f.calls()).toEqual([`${sha} 0`]);
    expect(f.remoteSha("feature")).toBe("");
  });

  it("lets the push pass when ci-local is green, and removes its temporary checkout", () => {
    const f = fixture();
    const sha = f.head();

    const result = f.push("origin", "feature");
    expect(result.out).toContain(`pre-push: the light check is green on ${sha}`);
    expect(result.status).toBe(0);
    expect(f.calls()).toEqual([`${sha} 0`]);
    expect(f.remoteSha("feature")).toBe(sha);
    expect(f.git("worktree", "list").split("\n")).toHaveLength(1);
  });

  it("runs ci-local on the commit of the push, not on the files of the working directory", () => {
    const f = fixture();
    const pushed = f.head();
    f.git("branch", "other");
    const head = f.commit("a.md", "Child One\n");
    write(f.repo, "not-committed.md", "draft\n");

    expect(f.push("origin", "other").status).toBe(0);
    expect(f.calls()).toEqual([`${pushed} 0`]);
    expect(f.remoteSha("other")).toBe(pushed);
    expect(head).not.toBe(pushed);
  });

  it("uses the green cache for a second push of the same commit, and runs ci-local for a new commit", () => {
    const f = fixture();
    const first = f.head();
    expect(f.push("origin", "feature").status).toBe(0);

    f.setResult(1);
    const again = f.push("origin", "feature:copy");
    expect(again.status).toBe(0);
    expect(again.out).toContain(`pre-push: ${first} is in the light green cache`);
    expect(f.calls()).toEqual([`${first} 0`]);
    expect(f.remoteSha("copy")).toBe(first);

    const second = f.commit("a.md", "Child One\n");
    expect(f.push("origin", "feature").status).not.toBe(0);
    expect(f.calls()).toEqual([`${first} 0`, `${second} 0`]);
    expect(f.remoteSha("feature")).toBe(first);
  });

  it("does not put a red commit in the cache", () => {
    const f = fixture();
    const sha = f.head();
    f.setResult(1);
    expect(f.push("origin", "feature").status).not.toBe(0);

    f.setResult(0);
    expect(f.push("origin", "feature").status).toBe(0);
    expect(f.calls()).toEqual([`${sha} 0`, `${sha} 0`]);
  });

  it("does not run ci-local for a branch delete", () => {
    const f = fixture();
    expect(f.push("origin", "feature").status).toBe(0);
    f.setResult(1);

    const result = f.push("origin", "--delete", "feature");
    expect(result.status).toBe(0);
    expect(result.out).toContain("pre-push: refs/heads/feature is a delete");
    expect(f.calls()).toHaveLength(1);
    expect(f.remoteSha("feature")).toBe("");
  });

  it("runs on a force push: red stops it, green lets it pass", () => {
    const f = fixture();
    const first = f.head();
    expect(f.push("origin", "feature").status).toBe(0);
    write(f.repo, "a.md", "Child One\n");
    f.git("add", "-A");
    f.commitNoHooks("--amend", "-m", "new history");
    const rewritten = f.head();

    f.setResult(1);
    const red = f.push("-f", "origin", "feature");
    expect(red.status).not.toBe(0);
    expect(red.out).toContain(`pre-push: FAILED the light check is red on ${rewritten}`);
    expect(f.remoteSha("feature")).toBe(first);

    f.setResult(0);
    expect(f.push("-f", "origin", "feature").status).toBe(0);
    expect(f.remoteSha("feature")).toBe(rewritten);
    expect(f.calls()).toEqual([`${first} 0`, `${rewritten} 0`, `${rewritten} 0`]);
  });

  it("runs ci-local one time for each different commit of one push", () => {
    const f = fixture();
    const first = f.head();
    f.git("branch", "same");
    f.git("branch", "old");
    const second = f.commit("a.md", "Child One\n");

    expect(f.push("origin", "feature", "same", "old").status).toBe(0);
    expect(f.calls().sort()).toEqual([`${first} 0`, `${second} 0`].sort());
  });

  it("stops all refs of one push when one commit is red", () => {
    const f = fixture();
    f.git("branch", "old");
    f.commit("a.md", "Child One\n");
    f.setResult(1);

    expect(f.push("origin", "feature", "old").status).not.toBe(0);
    expect(f.calls()).toHaveLength(1);
    expect(f.remoteSha("feature")).toBe("");
    expect(f.remoteSha("old")).toBe("");
  });

  it("stops the push when the commit has no scripts/ci-local.sh", () => {
    const f = fixture();
    f.git("rm", "-q", "scripts/ci-local.sh");
    f.commitNoHooks("-m", "remove ci-local");

    const result = f.push("origin", "feature");
    expect(result.status).not.toBe(0);
    expect(result.out).toContain("has no scripts/ci-local.sh");
    expect(f.remoteSha("feature")).toBe("");
  });
});

// Fake commands for the real scripts/ci-local.sh. Each call goes to the log with the commit of its checkout.
// A command fails when its line starts with FAIL_ON. podman fails always, so a call of it is visible twice.
const FAKE = `#!/usr/bin/env bash
name="$(basename "$0")"
line="$name $*"
echo "$line @$(git rev-parse HEAD 2>/dev/null)" >> "$STUB_CALLS"
if [ "$name" = podman ]; then echo "fake podman: the light check must not call podman" >&2; exit 99; fi
if [ "$name" = npx ] && [[ "$*" == *privacy-check/src/cli.ts* ]]; then
  echo "probe $("$PROBE_TSX" "$PROBE_FILE" "$PWD")" >> "$STUB_CALLS"
fi
if [ -n "\${FAIL_ON:-}" ]; then case "$line" in "$FAIL_ON"*) echo "fake $name: red"; exit 1 ;; esac; fi
exit 0
`;

// The probe asks the pepper.ts of the temporary checkout for the pepper. It prints only found or missing.
const PROBE = `const dir = process.argv[2] ?? "";
const { resolvePepper } = await import(dir + "/tools/privacy-check/src/pepper.ts");
console.log(resolvePepper({}, dir) === "" ? "pepper-missing" : "pepper-found");
`;

interface Light extends Fixture {
  /** The calls of the fake commands without the commit marker. */
  commands: () => string[];
  /** The commits that the fake commands saw. */
  commits: () => string[];
}

const LIGHT_COMMANDS = [
  "npm ci --no-audit --no-fund",
  "npm run typecheck",
  "npm run --silent check:ledger-fixtures",
  "npm test",
  "gitleaks git --redact --verbose --exit-code 1 .",
  "npx --no-install tsx tools/privacy-check/src/cli.ts --tree",
  "probe pepper-found",
];

/** A repository with the real scripts/ci-local.sh, the real pepper.ts and fake commands. The main checkout has a .env with a fake pepper. */
function light(): Light {
  const f = fixture();
  const dir = dirname(f.repo);
  const bin = join(dir, "bin");
  for (const name of ["npm", "npx", "gitleaks", "podman"]) write(dir, `bin/${name}`, FAKE, 0o755);
  write(dir, "probe.mts", PROBE);
  Object.assign(f.env, {
    PATH: `${bin}:${process.env.PATH ?? ""}`,
    HOME: dir,
    XDG_CACHE_HOME: join(dir, "cache"),
    GITLEAKS: join(bin, "gitleaks"),
    CI_LOCAL_NODE: process.versions.node.split(".")[0] ?? "22",
    PROBE_TSX: join(root, "node_modules", ".bin", "tsx"),
    PROBE_FILE: join(dir, "probe.mts"),
  });
  write(f.repo, "scripts/ci-local.sh", readFileSync(join(root, "scripts", "ci-local.sh"), "utf8"), 0o755);
  write(f.repo, "tools/privacy-check/src/pepper.ts", readFileSync(join(root, "tools", "privacy-check", "src", "pepper.ts"), "utf8"));
  write(f.repo, ".gitignore", ".env\n");
  f.git("add", "-A");
  f.commitNoHooks("-m", "real ci-local and pepper.ts");
  write(f.repo, ".env", "PRIVACY_PEPPER=fake-pepper-0123456789\n");
  const log = join(dir, "calls.log");
  const lines = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []);
  return {
    ...f,
    commands: () => lines().map((line) => line.replace(/ @[0-9a-f]*$/, "")),
    commits: () => [...new Set(lines().flatMap((line) => / @([0-9a-f]+)$/.exec(line)?.[1] ?? []))],
  };
}

describe("scripts/hooks/pre-push (the light check, with the real scripts/ci-local.sh)", () => {
  it("runs only the four groups: types, tests, secrets and personal data. It never calls podman", () => {
    const f = light();
    const sha = f.head();

    const result = f.push("origin", "feature");
    expect(result.status).toBe(0);
    expect(f.commands()).toEqual(LIGHT_COMMANDS);
    expect(f.commands().filter((line) => /crap|coverage|sql|migrate|stage|podman|build/.test(line))).toEqual([]);
    expect(result.out).toContain(`pre-push: the light check is green on ${sha}`);
    for (const step of ["npm run typecheck", "npm test", "gitleaks", "deny-list", "privacy"]) expect(result.out).toContain(step);
    for (const step of ["crap", "postgres", "sql-tests", "migrate", "kody-stage", "sandbox-image"]) expect(result.out).not.toContain(step);
    expect(f.remoteSha("feature")).toBe(sha);
  });

  it.each([
    ["types", "npm run typecheck"],
    ["ledger fixtures (inside the test group)", "npm run --silent check:ledger-fixtures"],
    ["tests", "npm test"],
    ["secrets (gitleaks)", "gitleaks"],
    ["personal data (privacy check)", "npx --no-install tsx tools/privacy-check"],
  ])("stops the push when the group %s fails", (_group, failOn) => {
    const f = light();
    f.env.FAIL_ON = failOn;

    const result = f.push("origin", "feature");
    expect(result.status).not.toBe(0);
    expect(result.out).toContain("pre-push: FAILED the light check is red on");
    expect(f.remoteSha("feature")).toBe("");
    expect(existsSync(join(f.repo, ".git", "pre-push-light-green"))).toBe(false);
  });

  it("stops the push when the deny-list finds a string in the pushed commit", () => {
    const f = light();
    f.env.DENYLIST = "Invented Private Word";
    f.commit("notes.md", "the text has invented private word in it\n");

    const result = f.push("origin", "feature");
    expect(result.status).not.toBe(0);
    expect(result.out).toContain("deny-list | FAIL");
    expect(result.out).not.toContain("Invented Private Word");
    expect(f.remoteSha("feature")).toBe("");
  });

  it("checks the exact pushed commit in a temporary checkout, not the working directory", () => {
    const f = light();
    const pushed = f.head();
    f.git("branch", "other");
    f.commit("a.md", "Child One\n");
    write(f.repo, "not-committed.md", "draft\n");

    expect(f.push("origin", "other").status).toBe(0);
    expect(f.commits()).toEqual([pushed]);
    expect(f.remoteSha("other")).toBe(pushed);
  });

  it("finds the PRIVACY_PEPPER of the main checkout from the temporary checkout", () => {
    const f = light();
    expect(f.push("origin", "feature").status).toBe(0);
    expect(f.commands()).toContain("probe pepper-found");

    const lone = light();
    rmSync(join(lone.repo, ".env"));
    expect(lone.push("origin", "feature").status).toBe(0);
    expect(lone.commands()).toContain("probe pepper-missing");
  });

  it("gives the privacy diff the merge base with origin/main", () => {
    const f = light();
    const base = f.head();
    f.git("update-ref", "refs/remotes/origin/main", base);
    f.commit("a.md", "Child One\n");

    expect(f.push("origin", "feature").status).toBe(0);
    expect(f.commands()).toContain(`npx --no-install tsx tools/privacy-check/src/cli.ts --tree --diff ${base}`);
  });

  it("keeps the light cache apart from the full ci-local cache and records", () => {
    const f = light();
    const sha = f.head();
    const common = join(f.repo, ".git");

    expect(f.push("origin", "feature").status).toBe(0);
    expect(existsSync(join(common, "pre-push-light-green", sha))).toBe(true);
    expect(existsSync(join(common, "ci-local-green"))).toBe(false);
    expect(existsSync(join(common, "ci-local-records"))).toBe(false);
    expect(spawnSync("bash", [join(root, "scripts", "ci-local-merge-gate.sh"), sha], { cwd: f.repo, env: f.env, encoding: "utf8" }).status).toBe(1);

    const calls = f.commands().length;
    const again = f.push("origin", "feature:copy");
    expect(again.out).toContain(`pre-push: ${sha} is in the light green cache`);
    expect(f.commands()).toHaveLength(calls);
  });

  it("does not take a stamp of the full ci-local cache for the light check, and does not cache a red result", () => {
    const f = light();
    const sha = f.head();
    mkdirSync(join(f.repo, ".git", "ci-local-green"), { recursive: true });
    writeFileSync(join(f.repo, ".git", "ci-local-green", sha), "2026-01-01T00:00:00Z\n");
    f.env.FAIL_ON = "npm test";

    expect(f.push("origin", "feature").status).not.toBe(0);
    expect(existsSync(join(f.repo, ".git", "pre-push-light-green", sha))).toBe(false);
    f.env.FAIL_ON = "";
    expect(f.push("origin", "feature").status).toBe(0);
    expect(f.commands().filter((line) => line === "npm test")).toHaveLength(2);
  });

  it("is a hook that names no check outside the four groups and never writes the full ci-local cache", () => {
    const hook = readFileSync(join(root, "scripts", "hooks", "pre-push"), "utf8");
    const code = hook.split("\n").filter((line) => !line.trimStart().startsWith("#")).join("\n");
    expect(code).toContain("scripts/ci-local.sh --light");
    expect(code).toContain("pre-push-light-green");
    expect(code).not.toMatch(/ci-local-green|ci-local-records|podman|crap|coverage|kody-stage|sandbox/);
  });
});

describe("scripts/install-hooks.sh and the pre-push hook", () => {
  const installHooks = (cwd: string, env: Record<string, string>) => spawnSync("bash", [join(root, "scripts", "install-hooks.sh")], { cwd, env, encoding: "utf8" });

  it("makes the hook run for a push from a worktree, with one green cache for all worktrees", () => {
    const f = fixture("/dev/null");
    const real = join(root, "scripts", "hooks", "pre-push");
    f.commit("scripts/hooks/pre-commit", "#!/usr/bin/env bash\nexit 0\n");
    f.commit("scripts/hooks/pre-push", `#!/usr/bin/env bash\necho "hook ran in $(pwd)" >&2\nexec "${real}" "$@"\n`);
    f.git("config", "--unset", "core.hooksPath");
    const sha = f.head();
    const worktree = join(dirname(f.repo), "worktree");
    f.git("worktree", "add", "-q", "-b", "side", worktree);
    const gitleaks = join(dirname(f.repo), "gitleaks");
    writeFileSync(gitleaks, "#!/bin/bash\nexit 0\n");
    chmodSync(gitleaks, 0o755);

    const install = installHooks(worktree, { ...f.env, GITLEAKS: gitleaks });
    expect(install.stdout + install.stderr).toContain("install-hooks: core.hooksPath is scripts/hooks");
    expect(install.status).toBe(0);

    const fromWorktree = spawnSync("git", ["push", "origin", "side"], { cwd: worktree, env: f.env, encoding: "utf8" });
    expect(fromWorktree.stderr).toContain(`hook ran in ${worktree}`);
    expect(fromWorktree.status).toBe(0);
    expect(f.remoteSha("side")).toBe(sha);

    const fromMain = f.push("origin", "feature");
    expect(fromMain.out).toContain(`pre-push: ${sha} is in the light green cache`);
    expect(fromMain.status).toBe(0);
    expect(f.calls()).toEqual([`${sha} 0`]);
  });

  it("fails in a checkout that has no scripts/hooks/pre-push", () => {
    const f = fixture("/dev/null");
    f.commit("scripts/hooks/pre-commit", "#!/usr/bin/env bash\nexit 0\n");

    const install = installHooks(f.repo, f.env);
    expect(install.status).not.toBe(0);
    expect(install.stderr).toContain("this checkout has no scripts/hooks/pre-push");
  });
});
