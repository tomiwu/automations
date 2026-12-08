import { paymentStream } from "./payment-journal.ts";
import type { Fee, Payment } from "./storage.ts";

export interface ProjectionRow {
  id: string;
  stream: string;
  status: string;
  amount: number;
  amountSource: string;
  notifiedAt: string | null;
  remindedAt: string | null;
}

export interface PaymentHead {
  stream: string;
  payload: Record<string, unknown>;
}

/** One difference between the Journal and the `payments` table. It names fields, never values. */
export interface PaymentDifference {
  stream: string;
  paymentId: string | null;
  problem: "missing_head" | "missing_row" | "mismatch";
  field?: string;
}

export const COMPARED_FIELDS = ["status", "amount", "amountSource", "notifiedAt", "remindedAt"] as const;

const iso = (date: Date | null): string | null => date?.toISOString() ?? null;

/** The rows of the `payments` table as `ProjectionRow`s. A Payment of an unknown Fee is left out. */
export function projectionRows(payments: readonly Payment[], fees: readonly Pick<Fee, "id" | "childId">[]): ProjectionRow[] {
  const childOf = new Map(fees.map((fee) => [fee.id, fee.childId]));
  return payments.flatMap((payment) => {
    const childId = childOf.get(payment.feeId);
    if (childId === undefined) return [];
    return [{
      id: payment.id,
      stream: paymentStream(childId, payment.feeId, payment.month),
      status: payment.status,
      amount: payment.amount,
      amountSource: payment.amountSource,
      notifiedAt: iso(payment.notifiedAt),
      remindedAt: iso(payment.remindedAt),
    }];
  });
}

function fieldDifferences(row: ProjectionRow, head: PaymentHead): PaymentDifference[] {
  return COMPARED_FIELDS.filter((field) => (head.payload[field] ?? null) !== row[field]).map((field) => ({
    stream: row.stream,
    paymentId: row.id,
    problem: "mismatch",
    field,
  }));
}

/**
 * Compares the Journal heads of the `payment:` streams with the `payments` table (the dual write of
 * payments contract section 7). An empty list means both writes match.
 */
const monthSuffix = (month: string): string => `:${month}`;

/** Keeps projection rows of one month (`YYYY-MM`). */
export function projectionRowsForMonth(rows: readonly ProjectionRow[], month: string): ProjectionRow[] {
  const suffix = monthSuffix(month);
  return rows.filter((row) => row.stream.endsWith(suffix));
}

/** Keeps Journal payment heads of one month. */
export function paymentHeadsForMonth(heads: readonly PaymentHead[], month: string): PaymentHead[] {
  const suffix = monthSuffix(month);
  return heads.filter(
    (head) => head.stream.startsWith("payment:") && (head.payload.month === month || head.stream.endsWith(suffix)),
  );
}

/** Compares the Journal heads and the projection rows of one month. */
export function comparePaymentsForMonth(
  heads: readonly PaymentHead[],
  rows: readonly ProjectionRow[],
  month: string,
): { journalCount: number; tableCount: number; differences: PaymentDifference[] } {
  const monthHeads = paymentHeadsForMonth(heads, month);
  const monthRows = projectionRowsForMonth(rows, month);
  return {
    journalCount: monthHeads.length,
    tableCount: monthRows.length,
    differences: comparePaymentsProjection(monthHeads, monthRows),
  };
}

export function comparePaymentsProjection(heads: readonly PaymentHead[], rows: readonly ProjectionRow[]): PaymentDifference[] {
  const headOf = new Map(heads.filter((head) => head.stream.startsWith("payment:")).map((head) => [head.stream, head]));
  const differences: PaymentDifference[] = [];
  for (const row of rows) {
    const head = headOf.get(row.stream);
    headOf.delete(row.stream);
    if (head === undefined) differences.push({ stream: row.stream, paymentId: row.id, problem: "missing_head" });
    else differences.push(...fieldDifferences(row, head));
  }
  for (const stream of headOf.keys()) differences.push({ stream, paymentId: null, problem: "missing_row" });
  return differences;
}
