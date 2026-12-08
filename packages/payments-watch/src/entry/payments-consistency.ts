import { checkMonth, formatConsistencyReport, paymentsConsistencyForMonth } from "../payments-consistency-check.ts";
import { entryDeps } from "./common.ts";
import { inputObject, checkKeys } from "@tomiwu/librus-watch";

/** Read-only. Compares Journal payment heads with the `payments` table for one month. Input: `{ month }` (`YYYY-MM`). */
export default async function paymentsConsistency(input: unknown = {}) {
  const object = inputObject(input);
  checkKeys(object, ["month"]);
  if (object.month === undefined) throw new Error("month is required.");
  const month = checkMonth(String(object.month));
  const { storage, familyId } = await entryDeps();
  const report = await paymentsConsistencyForMonth(storage, familyId, month);
  const lines = formatConsistencyReport(report);
  return { ok: report.differences.length === 0, month, journalCount: report.journalCount, tableCount: report.tableCount, differenceCount: report.differences.length, lines };
}