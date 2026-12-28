import { buildZbpText, cleanField, type ZbpInput } from "./zbp.ts";

/** Why a Payment has no QR code. `not_pending` is only for the shared check: the export lists pending Payments only. */
export type QrUnavailableReason = "online_only" | "unknown_amount" | "missing_transfer_data" | "stale_ledger" | "invalid_transfer_data";

export type PaymentMethod = "bank_transfer" | "online" | "unknown";

export type QrStatus = "pending" | "paid" | "skipped" | "cancelled";

export interface QrEligibilityInput {
  status: QrStatus;
  method: PaymentMethod;
  /** Grosze. Null when no amount is known. */
  amount: number | null;
  /** False when the Payment is linked to a ledger Account and the saved ledger is not fresh or does not support the amount. */
  ledgerOk: boolean;
  /** The transfer data of the Fee. Its `amountGrosze` is ignored: `amount` is used. */
  transfer: Omit<ZbpInput, "amountGrosze">;
}

/** Either the QR text or the reason for no QR. */
export type QrEligibility = { qr: string } | { reason: QrUnavailableReason | "not_pending" };

const isKnownAmount = (amount: number | null): amount is number => amount !== null && Number.isSafeInteger(amount) && amount > 0;

/** The text, or `invalid_transfer_data` when the NRB, the NIP, the recipient or the length is not valid. */
function textOf(input: QrEligibilityInput): QrEligibility {
  if (cleanField(input.transfer.recipient, 20) === "") return { reason: "invalid_transfer_data" };
  try {
    return { qr: buildZbpText({ ...input.transfer, amountGrosze: input.amount ?? 0 }) };
  } catch {
    return { reason: "invalid_transfer_data" };
  }
}

/** The reasons in the order of the checks. The first rule that is true gives the reason. */
const RULES: readonly (readonly [(input: QrEligibilityInput) => boolean, QrUnavailableReason | "not_pending"])[] = [
  [(input) => input.status !== "pending", "not_pending"],
  [(input) => input.method === "online", "online_only"],
  [(input) => !input.ledgerOk, "stale_ledger"],
  [(input) => input.method === "unknown", "missing_transfer_data"],
  [(input) => !isKnownAmount(input.amount), "unknown_amount"],
];

/**
 * The one rule for a QR code of a Payment. It gives a QR only for a pending bank transfer with a known positive amount,
 * a fresh ledger (when the Payment has one) and valid transfer data. Else it gives the reason. The order of the checks
 * is the order of the reasons. It does not log and it throws no error.
 */
export function qrEligibility(input: QrEligibilityInput): QrEligibility {
  const failed = RULES.find(([test]) => test(input));
  return failed ? { reason: failed[1] } : textOf(input);
}
