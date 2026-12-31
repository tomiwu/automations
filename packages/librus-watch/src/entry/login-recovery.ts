import { scheduledResult, type FetchCount, type ScheduledResult } from "@automations/shared";
import { checkKeys, inputObject } from "../exports.ts";
import { INPUT_KEYS, type JobInput } from "../input-contracts.ts";
import { readLoginMarker, recoveryDue } from "../login-recovery.ts";
import { runLibrusWatchReport } from "../run.ts";
import { createTelegramMessenger, entryDeps } from "./common.ts";

/**
 * Runs one more scheduled pass after a scheduled run failed to log in to Librus (a login timeout). It reads the login
 * marker that `./scheduled` stored. Without a marker, with a marker older than 3 hours, or after a recovery for that
 * marker, it ends at once: no Librus request and no Supabase request. Otherwise it runs the same pass as `./scheduled`
 * one time, with the fetch reserve rules, then clears the marker or marks it as recovered. It sends the Morning report
 * only when the failed run was a report run and the report is not queued yet.
 * Input: none. Any key is rejected.
 * Returns the same form as `./scheduled`: `{ ok: true, fetches }`, or `{ ok: false, partialFailures, fetches }`.
 */
export default async function loginRecovery(input: JobInput = {}): Promise<ScheduledResult & { fetches: FetchCount }> {
  checkKeys(inputObject(input), INPUT_KEYS["./login-recovery"]);
  const deps = await entryDeps();
  const marker = deps.markerStore ? await readLoginMarker(deps.markerStore) : undefined;
  if (!recoveryDue(marker, deps.runtime.now())) {
    deps.runtime.log("info", "login recovery: no fresh marker, nothing to do");
    return { ...scheduledResult([]), fetches: deps.counter.count() };
  }
  const { partialFailures } = await runLibrusWatchReport({
    ...deps,
    messenger: createTelegramMessenger(deps.counter),
    recoveryOf: marker,
  });
  return { ...scheduledResult(partialFailures), fetches: deps.counter.count() };
}
