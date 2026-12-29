import type { PaymentStatus } from "@automations/librus-data";
import { buildZbpText, cleanField, type ZbpInput } from "./zbp.ts";

export type QrUnavailableReason = "online_only" | "unknown_amount" | "missing_transfer_data" | "stale_ledger" | "invalid_transfer_data" | "unconfirmed_transfer_data";

export type PaymentMethod = "bank_transfer" | "online" | "unknown";

export interface QrEligibilityInput {
  status: PaymentStatus;
  method: PaymentMethod;
  /** Grosze. Null when no amount is known. */
  amount: number | null;
  /** False when the Payment is linked to a ledger Account and the saved ledger is not fresh or does not support the amount. */
  ledgerOk: boolean;
  transfer: Omit<ZbpInput, "amountGrosze">;
  /** The reason that a transfer profile gives for no QR (#363). It comes after the amount and the ledger rules. */
  blocked?: QrUnavailableReason | undefined;
}

/** Either the QR text or the reason for no QR. `not_pending` does not occur in the export: it lists pending Payments only. */
export type QrEligibility = { qr: string } | { reason: QrUnavailableReason | "not_pending" };

const isKnownAmount = (amount: number | null): amount is number => amount !== null && Number.isSafeInteger(amount) && amount > 0;

/** The text, or `invalid_transfer_data` when the NRB, the NIP, the recipient or the length is not valid. */
function textOf(input: QrEligibilityInput): QrEligibility {
  if (cleanField(input.transfer.recipient, 20) === "") return { reason: "invalid_transfer_data" };
  try {
    return { qr: buildZbpText({ ...input.transfer, amountGrosze: input.amount! }) };
  } catch {
    return { reason: "invalid_transfer_data" };
  }
}

type Reason = QrUnavailableReason | "not_pending";

const when = (test: (input: QrEligibilityInput) => boolean, reason: Reason) => (input: QrEligibilityInput): Reason | undefined => (test(input) ? reason : undefined);

/** The first rule that gives a reason wins. `stale_ledger` comes before `missing_transfer_data`: a Payment of a stale ledger has no known Fee. */
const RULES: readonly ((input: QrEligibilityInput) => Reason | undefined)[] = [
  when((input) => input.status !== "pending", "not_pending"),
  when((input) => input.method === "online", "online_only"),
  when((input) => !isKnownAmount(input.amount), "unknown_amount"),
  when((input) => !input.ledgerOk, "stale_ledger"),
  (input) => input.blocked,
  when((input) => input.method === "unknown", "missing_transfer_data"),
];

/**
 * The one rule for a QR code of a Payment. It gives a QR only for a pending bank transfer with a known positive amount,
 * a fresh ledger (when the Payment has one) and valid transfer data. Else it gives the reason. It does not log and it
 * throws no error.
 */
export function qrEligibility(input: QrEligibilityInput): QrEligibility {
  const reason = RULES.map((rule) => rule(input)).find((found) => found !== undefined);
  return reason ? { reason } : textOf(input);
}
