import { kodyStorage } from "@automations/shared/kody";
import { saveDueDayRules, type DueDayRule } from "../due-day-rules.ts";
import type { SetDueDayRulesInput } from "../input-contracts.ts";

/**
 * Replaces the due-day rules in the package storage. Only the owner calls it through Kody. It needs no `credentialKey` and does not change the deployment config or its flags. It writes nothing to Supabase.
 * Input: { rules: { service, dueDay }[] }. `service` is a ledger Service (`activenow`, `edusky` or `mondo`). `dueDay` is a whole number from 1 to 28. A ledger charge of that Service is due on that day of its month, not on the day of the charge. The rules also set the due day of a stored `pending` Payment when it is read; a `paid`, `skipped` or `cancelled` Payment keeps its stored due day. An empty list removes every rule. An unknown Service, a day out of range, an unknown key or a Service that is in the list twice fails the call, and nothing is saved.
 *
 * @param input - `{ rules: [...] }`.
 * @returns `{ rules }`: the saved rules. A rule holds no bank data and no personal data.
 */
export default function setDueDayRules(input: SetDueDayRulesInput): Promise<{ rules: DueDayRule[] }> {
  return saveDueDayRules(kodyStorage(), input);
}
