import type { KodyStorage } from "@automations/shared/kody";
import { INPUT_KEYS } from "./input-contracts.ts";
import { setConfigFlag } from "./set-config-flag.ts";

/** Sets only `debtAlertsEnabled` in the stored deployment config. It needs no `credentialKey`. It returns only the new flag value. */
export function setDebtAlerts(storage: KodyStorage, input: unknown): Promise<{ debtAlertsEnabled: boolean }> {
  return setConfigFlag(storage, "debtAlertsEnabled", input, INPUT_KEYS["./set-debt-alerts"]);
}
