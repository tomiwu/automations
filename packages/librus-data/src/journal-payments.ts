import { createHash } from "node:crypto";
import type { ConfirmationSource, Fee, JournalEvent, Payment, PaymentStage } from "./storage.ts";

const dateOf = (value: unknown): Date | null => (typeof value === "string" ? new Date(value) : null);

const paymentStatus = (value: unknown): Payment["status"] | null => {
  if (value === "pending" || value === "paid" || value === "skipped" || value === "cancelled") return value;
  return null;
};

const textOf = (payload: Record<string, unknown>, key: string): string => (typeof payload[key] === "string" ? payload[key] : "");

const amountSourceOf = (value: unknown): Payment["amountSource"] => (value === "page" ? "page" : "config");

/** A stable Payment id from a `payment:` stream when the projection has no row. */
export function paymentIdForStream(stream: string): string {
  const hex = createHash("sha256").update(stream).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

/** The stages that a Journal payload lists as suppressed (never sent). */
export function suppressedStages(value: unknown): PaymentStage[] {
  return Array.isArray(value) ? value.filter((stage): stage is PaymentStage => stage === "notified" || stage === "reminded") : [];
}

/** The `suppressed` field of a Payment, only when the payload lists a stage. */
function suppressedOf(value: unknown): Pick<Payment, "suppressed"> {
  const stages = suppressedStages(value);
  return stages.length > 0 ? { suppressed: stages } : {};
}

const SOURCES: readonly unknown[] = ["parent_dashboard", "parent_telegram", "organizer_ledger"] satisfies ConfirmationSource[];

/** The stored fields of the actual payment date and the confirmation. An old event has none of them, and then the Payment has none. */
function confirmationOf(payload: Record<string, unknown>): Pick<Payment, "paidOn" | "confirmationSource" | "organizerConfirmedAt"> {
  const source = payload.confirmationSource;
  return {
    ...("paidOn" in payload ? { paidOn: textOf(payload, "paidOn") || null } : {}),
    ...(SOURCES.includes(source) ? { confirmationSource: source as ConfirmationSource } : {}),
    ...(typeof payload.organizerConfirmedAt === "string" ? { organizerConfirmedAt: new Date(payload.organizerConfirmedAt) } : {}),
  };
}

/** The due day that the head stored: a number, or null for no due date. An old event without the field gives none. */
function dueDayOf(payload: Record<string, unknown>): Pick<Payment, "dueDay"> {
  const value = payload.dueDay;
  if (value === null) return { dueDay: null };
  return typeof value === "number" ? { dueDay: value } : {};
}

function paymentBody(
  head: JournalEvent,
  familyId: string,
  tableRow: Payment | undefined,
  core: { feeId: string; month: string; status: Payment["status"] },
): Payment {
  const payload = head.payload;
  return {
    id: tableRow?.id ?? paymentIdForStream(head.stream),
    familyId,
    feeId: core.feeId,
    month: core.month,
    status: core.status,
    amount: Number(payload.amount),
    amountSource: amountSourceOf(payload.amountSource),
    notifiedAt: dateOf(payload.notifiedAt),
    remindedAt: dateOf(payload.remindedAt),
    decidedAt: dateOf(payload.decidedAt),
    decidedBy: textOf(payload, "decidedBy") || null,
    refundCheckAt: tableRow?.refundCheckAt ?? null,
    ...suppressedOf(payload.suppressed),
    ...dueDayOf(payload),
    ...confirmationOf(payload),
    createdAt: tableRow?.createdAt ?? head.recordedAt,
  };
}

function paymentFromHead(head: JournalEvent, familyId: string, tableRow: Payment | undefined): Payment | null {
  const payload = head.payload;
  const feeId = textOf(payload, "feeId");
  const month = textOf(payload, "month");
  const status = paymentStatus(payload.status);
  if (!feeId || !month || status === null) return null;
  return paymentBody(head, familyId, tableRow, { feeId, month, status });
}

function headPayment(head: JournalEvent, familyId: string, feeOf: Map<string, Fee>, tableOf: Map<string, Payment>): Payment | null {
  if (!head.stream.startsWith("payment:")) return null;
  const feeId = textOf(head.payload, "feeId");
  if (!feeOf.has(feeId)) return null;
  const month = textOf(head.payload, "month");
  return paymentFromHead(head, familyId, tableOf.get(`${feeId}:${month}`));
}

/**
 * The Payments of the Family from the Journal heads, with ids and refund flags from the projection table when present.
 * A head without `feeId` or `month` is left out.
 */
export function paymentsFromJournalHeads(
  heads: readonly JournalEvent[],
  fees: readonly Fee[],
  familyId: string,
  table: readonly Payment[],
): Payment[] {
  const feeOf = new Map(fees.map((fee) => [fee.id, fee]));
  const tableOf = new Map(table.map((row) => [`${row.feeId}:${row.month}`, row]));
  const payments = heads.flatMap((head) => {
    const payment = headPayment(head, familyId, feeOf, tableOf);
    return payment ? [payment] : [];
  });
  return payments.sort((a, b) => a.month.localeCompare(b.month) || a.feeId.localeCompare(b.feeId));
}