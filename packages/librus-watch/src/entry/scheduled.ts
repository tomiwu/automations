import { scheduledResult, type FetchCount, type ScheduledResult } from "@automations/shared";
import { checkKeys, inputObject } from "../exports.ts";
import { INPUT_KEYS, type JobInput } from "../input-contracts.ts";
import { runLibrusWatchReport } from "../run.ts";
import { createTelegramMessenger, entryDeps } from "./common.ts";

/**
 * Runs one scheduled pass: the Watchers of each Librus Account, the Morning report on report runs, and the
 * delivery of the Outbox. It reads the config from Supabase.
 * Input: none. Any key is rejected.
 * It does not reject for a partial failure: a failed Watcher, timetable, Account or delivery gives
 * `{ ok: false, partialFailures: [{ part, service, outcome }] }` and the run keeps its saved data.
 * `{ ok: true }` means that every part succeeded. It rejects only for a fault that stops the run (for example the config).
 */
export default async function scheduled(input: JobInput = {}): Promise<ScheduledResult & { fetches: FetchCount }> {
  checkKeys(inputObject(input), INPUT_KEYS["./scheduled"]);
  const deps = await entryDeps();
  const { partialFailures } = await runLibrusWatchReport({ ...deps, messenger: createTelegramMessenger(deps.counter) });
  return { ...scheduledResult(partialFailures), fetches: deps.counter.count() };
}
