import type { SetDashboardReadJournalInput } from "../input-contracts.ts";
import { kodyStorage } from "@automations/shared/kody";
import { setDashboardReadJournal } from "../set-dashboard-read-journal.ts";

/**
 * Sets only `dashboardReadJournal` in the stored deployment config. Only the owner calls it through Kody (the same
 * access as `./configure`). It needs no `credentialKey`: the other stored fields stay as they are.
 * Input: { dashboardReadJournal: boolean }. `true` makes the Dashboard read the Journal; `false` makes it read the table.
 * Any other key is rejected.
 *
 * @param input - `{ dashboardReadJournal: true | false }`.
 * @returns `{ dashboardReadJournal }`, the new value. It never returns the config.
 *
 * @example
 * import setDashboardReadJournal from "kody:@tomiwu/payments-watch/set-dashboard-read-journal";
 * await setDashboardReadJournal({ dashboardReadJournal: true });
 */
export default function setDashboardReadJournalEntry(input: SetDashboardReadJournalInput): Promise<{ dashboardReadJournal: boolean }> {
  return setDashboardReadJournal(kodyStorage(), input);
}
