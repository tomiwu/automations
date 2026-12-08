import {
  comparePaymentsForMonth,
  comparePaymentsProjection,
  projectionRows,
  type PaymentDifference,
  type StorageAdapter,
} from "@automations/librus-data";

export interface PaymentsConsistencyReport {
  month: string;
  journalCount: number;
  tableCount: number;
  differences: PaymentDifference[];
}

const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

export function checkMonth(value: string): string {
  if (!MONTH.test(value)) throw new Error("month must be YYYY-MM.");
  return value;
}

/** Read only. Compares Journal payment heads with the `payments` table for one month. */
export async function paymentsConsistencyForMonth(
  storage: StorageAdapter,
  familyId: string,
  month: string,
): Promise<PaymentsConsistencyReport> {
  const fees = await storage.listFees(familyId);
  const feeChild = fees.map((fee) => ({ id: fee.id, childId: fee.childId }));
  const payments = await storage.listPayments(familyId);
  const rows = projectionRows(payments, feeChild);
  const heads = (await storage.listHeads(familyId, { kinds: ["payment"] })).map((head) => ({
    stream: head.stream,
    payload: head.payload,
  }));
  const report = comparePaymentsForMonth(heads, rows, month);
  return { month, ...report };
}

/** Lines for a report: counts and each difference, with no amounts and no personal data. */
export function formatConsistencyReport(report: PaymentsConsistencyReport): string[] {
  const { month, journalCount, tableCount, differences } = report;
  const lines = [`Month ${month}: table ${tableCount}, Journal ${journalCount}, differences ${differences.length}`];
  for (const item of differences) lines.push(`${item.problem}  ${item.stream}  ${item.paymentId ?? "-"}  ${item.field ?? ""}`.trimEnd());
  return lines;
}
