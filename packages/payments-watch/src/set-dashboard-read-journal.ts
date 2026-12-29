import type { KodyStorage } from "@automations/shared/kody";
import { INPUT_KEYS } from "./input-contracts.ts";
import { setConfigFlag } from "./set-config-flag.ts";

/** Sets only `dashboardReadJournal` in the stored deployment config. It needs no `credentialKey`. It returns only the new flag value. */
export function setDashboardReadJournal(storage: KodyStorage, input: unknown): Promise<{ dashboardReadJournal: boolean }> {
  return setConfigFlag(storage, "dashboardReadJournal", input, INPUT_KEYS["./set-dashboard-read-journal"]);
}
