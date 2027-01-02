import { kodyStorage } from "@automations/shared/kody";
import { dueDayRulesExport } from "../due-day-rules.ts";
import type { DueDayRulesInput } from "../input-contracts.ts";

/**
 * Read-only: the due-day rules of the ledger Services. It reads the package storage only (no fetch) and writes nothing.
 * Input: none. Any key is rejected.
 * Returns `{ rules, invalidServices }`. Each rule has `service` and `dueDay` (1 to 28). `invalidServices` lists the stored rules that fail the checks and are not used.
 */
export default function dueDayRules(input: DueDayRulesInput = {}) {
  return dueDayRulesExport(kodyStorage(), input);
}
