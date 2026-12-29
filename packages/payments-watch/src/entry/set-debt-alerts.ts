import type { SetDebtAlertsInput } from "../input-contracts.ts";
import { kodyStorage } from "@automations/shared/kody";
import { setDebtAlerts } from "../set-debt-alerts.ts";

/**
 * Sets only `debtAlertsEnabled` in the stored deployment config. Only the owner calls it through Kody (the same
 * access as `./configure`). It needs no `credentialKey`: the other stored fields stay as they are.
 * Input: { debtAlertsEnabled: boolean }. `true`: with `remindersEnabled` off, the scheduled run sends one Telegram alert a
 * day for each debt or overdue Payment. `false`: it sends none. Any other key is rejected.
 *
 * @param input - `{ debtAlertsEnabled: true | false }`.
 * @returns `{ debtAlertsEnabled }`, the new value. It never returns the config.
 *
 * @example
 * import setDebtAlerts from "kody:@tomiwu/payments-watch/set-debt-alerts";
 * await setDebtAlerts({ debtAlertsEnabled: true });
 */
export default function setDebtAlertsEntry(input: SetDebtAlertsInput): Promise<{ debtAlertsEnabled: boolean }> {
  return setDebtAlerts(kodyStorage(), input);
}
