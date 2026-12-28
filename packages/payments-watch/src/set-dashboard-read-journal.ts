import { patchStoredConfig, type ConfigStorage } from "@automations/shared";
import { checkKeys, inputObject } from "@tomiwu/librus-watch";
import { INPUT_KEYS } from "./input-contracts.ts";

const FLAG = "dashboardReadJournal";

function flagOf(input: unknown): boolean {
  const object = inputObject(input);
  checkKeys(object, INPUT_KEYS["./set-dashboard-read-journal"]);
  if (typeof object[FLAG] !== "boolean") throw new Error(`${FLAG} must be true or false.`);
  return object[FLAG];
}

/**
 * Sets only `dashboardReadJournal` in the stored deployment config (see `patchStoredConfig`). It returns only the new
 * flag value.
 */
export async function setDashboardReadJournal(storage: ConfigStorage, input: unknown): Promise<{ dashboardReadJournal: boolean }> {
  const flag = flagOf(input);
  await patchStoredConfig(storage, { [FLAG]: flag });
  return { dashboardReadJournal: flag };
}
