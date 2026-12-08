import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StatusFile, statePaths } from "./state.ts";

const dirs: string[] = [];
afterEach(() => { while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true }); });

function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "loop-state-"));
  dirs.push(dir);
  return dir;
}

describe("statePaths", () => {
  it("puts the pid, lock, status and webhook files in the state directory", () => {
    expect(statePaths("/workspace/example-state")).toEqual({
      dir: "/workspace/example-state",
      pid: "/workspace/example-state/loop.pid",
      lock: "/workspace/example-state/loop.lock",
      status: "/workspace/example-state/loop.status.json",
      webhook: "/workspace/example-state/webhook.env",
    });
  });
});

describe("StatusFile", () => {
  function clock() {
    let ms = Date.parse("2026-12-08T10:00:00Z");
    return { now: () => new Date(ms), tick: (seconds: number) => { ms += seconds * 1000; } };
  }

  it("writes last_progress_at, with mode 600, in a missing directory", () => {
    const path = join(temp(), "nested", "loop.status.json");
    const time = clock();
    new StatusFile(path, { pid: 42, repo: "owner/example" }, time.now).progress("start");
    const status = JSON.parse(readFileSync(path, "utf8"));
    expect(status).toMatchObject({ pid: 42, repo: "owner/example", state: "start", last_progress_at: "2026-12-08T10:00:00.000Z" });
    expect((statSync(path).mode & 0o777).toString(8)).toBe("600");
  });

  it("moves last_progress_at on progress and keeps it on a note", () => {
    const path = join(temp(), "loop.status.json");
    const time = clock();
    const file = new StatusFile(path, { pid: 1, repo: undefined }, time.now);
    file.progress("start");
    time.tick(60);
    const noted = file.note("waiting for CI", { issue: 7 });
    expect(noted).toMatchObject({ updated_at: "2026-12-08T10:01:00.000Z", last_progress_at: "2026-12-08T10:00:00.000Z", issue: 7 });
    time.tick(60);
    expect(file.progress("merged", { issue: 7, pr: "https://example.com/pr/1" }).last_progress_at).toBe("2026-12-08T10:02:00.000Z");
  });
});
