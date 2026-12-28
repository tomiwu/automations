import type { NoInput } from "../input-contracts.ts";
import { checkKeys, inputObject } from "../exports.ts";
import { INPUT_KEYS } from "../input-contracts.ts";
import { runActivitiesWatch } from "../run.ts";
import { entryDeps, telegramMessenger } from "./common.ts";

/**
 * Runs one scheduled pass: the Watcher of each ActiveNow and Edusky Account and the delivery of the
 * Outbox. It reads the config from Supabase.
 * Input: none. Any key is rejected.
 * It rejects when an Account or the delivery failed.
 */
export default async function scheduled(input: NoInput = {}): Promise<{ ok: true }> {
  checkKeys(inputObject(input), INPUT_KEYS["./scheduled"]);
  const failures = await runActivitiesWatch({ ...(await entryDeps()), messenger: telegramMessenger });
  if (failures.length > 0) throw new Error(failures.join("; "));
  return { ok: true };
}
