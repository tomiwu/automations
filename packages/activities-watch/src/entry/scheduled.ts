import { scheduledResult, type ScheduledResult } from "@automations/shared";
import { checkKeys, inputObject } from "../exports.ts";
import { INPUT_KEYS, type JobInput } from "../input-contracts.ts";
import { runActivitiesWatchReport } from "../run.ts";
import { entryDeps, telegramMessenger } from "./common.ts";

/**
 * Runs one scheduled pass: the Watcher of each ActiveNow and Edusky Account and the delivery of the
 * Outbox. It reads the config from Supabase.
 * Input: none. Any key is rejected.
 * It does not reject for a partial failure: a failed Account, ledger, Journal write or delivery gives
 * `{ ok: false, partialFailures: [{ part, service, outcome }] }` and the run keeps its saved data.
 * `{ ok: true }` means that every part succeeded. It rejects only for a fault that stops the run (for example the config).
 */
export default async function scheduled(input: JobInput = {}): Promise<ScheduledResult> {
  checkKeys(inputObject(input), INPUT_KEYS["./scheduled"]);
  const { partialFailures } = await runActivitiesWatchReport({ ...(await entryDeps()), messenger: telegramMessenger });
  return scheduledResult(partialFailures);
}
