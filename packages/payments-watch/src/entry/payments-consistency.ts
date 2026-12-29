import { limitDiagnosticResult } from "@automations/shared";
import { checkMonth, formatConsistencyReport, paymentsConsistencyForMonth } from "../payments-consistency-check.ts";
import { entryDeps } from "./common.ts";
import { inputObject, checkKeys } from "@tomiwu/librus-watch";
import { INPUT_KEYS, type PaymentsConsistencyInput } from "../input-contracts.ts";

/**
 * Read-only. Compares Journal payment heads with the `payments` table for one month.
 * Input: { month: string }. `month` is `YYYY-MM` and is required. Other keys are rejected.
 */
export default async function paymentsConsistency(input: PaymentsConsistencyInput) {
  const object = inputObject(input);
  checkKeys(object, INPUT_KEYS["./payments-consistency"]);
  if (object.month === undefined) throw new Error("month is required.");
  const month = checkMonth(String(object.month));
  const { storage, familyId } = await entryDeps();
  const report = await paymentsConsistencyForMonth(storage, familyId, month);
  const lines = formatConsistencyReport(report);
  return limitDiagnosticResult({ ok: report.differences.length === 0, month, journalCount: report.journalCount, tableCount: report.tableCount, differenceCount: report.differences.length, lines });
}