import { comparePaymentsForMonth, comparePaymentsProjection, type PaymentDifference, type PaymentHead, type ProjectionRow } from "@automations/librus-data";
interface PrintDeps {
  print: (line: string) => void;
}

export interface ConsistencyData {
  paymentCount: number;
  headCount: number;
  differences: PaymentDifference[];
  monthReport: { journalCount: number; tableCount: number } | null;
  month?: string;
}

export function consistencyData(heads: readonly PaymentHead[], rows: readonly ProjectionRow[], month: string | undefined, paymentCount: number, headCount: number): ConsistencyData {
  const monthReport = month === undefined ? null : comparePaymentsForMonth(heads, rows, month);
  return {
    paymentCount,
    headCount,
    differences: monthReport?.differences ?? comparePaymentsProjection(heads, rows),
    monthReport,
    month,
  };
}

function countLine(data: ConsistencyData): string {
  if (data.monthReport === null) {
    return `Payments: ${data.paymentCount}, Journal heads: ${data.headCount}, differences: ${data.differences.length}`;
  }
  return `Month ${data.month}: table ${data.monthReport.tableCount}, Journal ${data.monthReport.journalCount}, differences: ${data.differences.length}`;
}

export function printConsistency(deps: PrintDeps, data: ConsistencyData): void {
  deps.print(countLine(data));
  for (const item of data.differences) deps.print(`${item.problem}  ${item.stream}  ${item.paymentId ?? "-"}  ${item.field ?? ""}`.trimEnd());
  if (data.differences.length > 0) throw new Error(`${data.differences.length} difference(s) between the Journal and the payments table`);
}