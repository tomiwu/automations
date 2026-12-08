// Loop state files: pid, lock and status. They live in one state directory outside /tmp,
// for example /workspace/automations-state.
import { chmodSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface StatePaths {
  dir: string;
  pid: string;
  lock: string;
  status: string;
  webhook: string;
}

/** The files in the state directory. */
export function statePaths(dir: string): StatePaths {
  return {
    dir,
    pid: join(dir, "loop.pid"),
    lock: join(dir, "loop.lock"),
    status: join(dir, "loop.status.json"),
    webhook: join(dir, "webhook.env"),
  };
}

export interface LoopStatus {
  pid: number;
  repo: string | undefined;
  state: string;
  issue?: number;
  pr?: string;
  started_at: string;
  updated_at: string;
  /** The time of the last step that moved the loop forward. */
  last_progress_at: string;
}

type Detail = { issue?: number; pr?: string };

/** The status file. `progress` moves `last_progress_at`; `note` only changes the state text. */
export class StatusFile {
  private lastProgress: string;
  private readonly startedAt: string;

  constructor(
    private readonly path: string,
    private readonly base: { pid: number; repo: string | undefined },
    private readonly now: () => Date = () => new Date(),
  ) {
    this.startedAt = this.lastProgress = now().toISOString();
  }

  progress(state: string, detail: Detail = {}): LoopStatus {
    this.lastProgress = this.now().toISOString();
    return this.write(state, detail);
  }

  note(state: string, detail: Detail = {}): LoopStatus {
    return this.write(state, detail);
  }

  private write(state: string, detail: Detail): LoopStatus {
    const status: LoopStatus = {
      ...this.base,
      state,
      ...detail,
      started_at: this.startedAt,
      updated_at: this.now().toISOString(),
      last_progress_at: this.lastProgress,
    };
    mkdirSync(join(this.path, ".."), { recursive: true, mode: 0o700 });
    const temp = `${this.path}.tmp`;
    writeFileSync(temp, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
    chmodSync(temp, 0o600);
    renameSync(temp, this.path);
    return status;
  }
}
