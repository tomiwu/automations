import type { NoInput } from "../input-contracts.ts";
import type { FetchCount } from "@automations/shared";
import { checkKeys, inputObject } from "../exports.ts";
import { INPUT_KEYS } from "../input-contracts.ts";
import { runLibrusWatch } from "../run.ts";
import { entryDeps, telegramMessenger } from "./common.ts";

/**
 * Runs one scheduled pass: the Watchers of each Librus Account, the Morning report on report runs, and the
 * delivery of the Outbox. It reads the config from Supabase.
 * Input: none. Any key is rejected.
 * It rejects when a Watcher, an Account or the delivery failed.
 */
export default async function scheduled(input: NoInput = {}): Promise<{ ok: true; fetches: FetchCount }> {
  checkKeys(inputObject(input), INPUT_KEYS["./scheduled"]);
  const deps = await entryDeps();
  const failures = await runLibrusWatch({ ...deps, messenger: telegramMessenger });
  if (failures.length > 0) throw new Error(failures.join("; "));
  return { ok: true, fetches: deps.counter.count() };
}
