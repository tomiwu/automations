// The merge gate of the loop: merge only when every required GitHub check on the exact head SHA is `success`.
// A skipped job is allowed. GitHub refuses the merge when the head changed (`--match-head-commit`).

export interface Job {
  name: string;
  status: string;
  conclusion: string | null;
}

export type CiState = "none" | "pending" | "success" | "failure";

export const DEFAULT_REQUIRED_CHECKS = "build,sql,secrets";

export function parseRequired(text: string): string[] {
  const names = text.split(",").map((s) => s.trim()).filter(Boolean);
  if (!names.length) throw new Error("LOOP_REQUIRED_CHECKS has no check name.");
  return names;
}

/** Read the jobs of `gh run view --json jobs --jq .jobs`. Bad text gives `undefined` (state unknown). */
export function parseJobs(text: string): Job[] | undefined {
  try {
    const data: unknown = JSON.parse(text || "[]");
    return Array.isArray(data) ? (data as Job[]) : undefined;
  } catch {
    return undefined;
  }
}

const PASSED = new Set(["success", "skipped"]);
const passed = (job: Job): boolean => job.status === "completed" && PASSED.has(job.conclusion ?? "");
const failed = (job: Job): boolean => job.status === "completed" && !PASSED.has(job.conclusion ?? "");

/** The state of the required checks. A required job that did not report yet is `pending`. */
export function requiredState(jobs: Job[], required: string[]): CiState {
  if (!jobs.length) return "none";
  const named = jobs.filter((job) => required.includes(job.name));
  if (named.some(failed)) return "failure";
  const allReported = required.every((name) => named.some((job) => job.name === name));
  return allReported && named.every(passed) ? "success" : "pending";
}

/** The CI state of one head SHA: `runCount` is the number of workflow runs on it, `jobs` are their jobs. */
export function ciState(sha: string, runCount: number, jobs: Job[], required: string[]): CiState {
  if (!sha) return "pending";
  if (runCount === 0) return "none";
  return jobs.length ? requiredState(jobs, required) : "pending";
}

export type MergePlan = { ok: true; args: string[] } | { ok: false; reason: string };

/** The `gh pr merge` arguments, or the reason to refuse. The merge is bound to `sha` with `--match-head-commit`. */
export function mergePlan(url: string, sha: string, jobs: Job[], required: string[]): MergePlan {
  if (!/^[0-9a-f]{40}([0-9a-f]{24})?$/.test(sha)) return { ok: false, reason: "no full head SHA" };
  const state = requiredState(jobs, required);
  if (state !== "success") return { ok: false, reason: `required checks are ${state} on ${sha}` };
  return { ok: true, args: ["pr", "merge", url, "--squash", "--delete-branch", "--match-head-commit", sha] };
}
