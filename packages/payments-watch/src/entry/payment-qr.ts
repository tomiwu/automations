import { kodyStorage } from "@automations/shared/kody";
import type { PaymentQrInput } from "../input-contracts.ts";
import { paymentQrExport } from "../payment-qr-export.ts";
import { entryDeps } from "./common.ts";

/**
 * Read-only: the pending Payments of the current month and the 12 months before it, with a ready ZBP QR text for each open bank transfer. It reads Supabase (5 fetches at most) and the private transfer profiles of the package storage (no fetch). It writes nothing and sends no message. It is the only export that returns transfer data (the QR text). The QR text is built for each request and is never stored or logged.
 * Input: { childIds?: string[] }. `childIds` are UUIDs of Children from the ./children export of @tomiwu/librus-watch (not child names). Without `childIds` the result has the Payments of every Child. Other keys and unknown Children are rejected.
 * Returns `{ version: 1, generatedAt, lastSavedAt, timezone, payments, fetches }`. `lastSavedAt` maps each requested Child ID to the time of its last saved payments check, or null. Each Payment has `paymentId`, `childId`, `organizer`, `month`, `dueDate`, `amount` (grosze or null), `currency` (`PLN`), `status` (`pending`), `method` (`bank_transfer`, `online`, `unknown`), `qrPayload`, `qrUnavailableReason` (`online_only`, `unknown_amount`, `missing_transfer_data`, `stale_ledger`, `invalid_transfer_data`, `unconfirmed_transfer_data`) and `qrValidUntil`. Sorted by due date (no date last), then `paymentId`. A Payment of a ledger Account that has a confirmed transfer profile gets a bank-transfer QR from that profile, also when the organizer offers PayU. The export never returns the profile. With a due-day rule for the Service of the ledger, `dueDate` is the rule day of the month.
 */
export default async function paymentQr(input: PaymentQrInput = {}) {
  const { storage, familyId, runtime, counter, dueDayRules } = await entryDeps();
  return paymentQrExport({ storage, familyId, runtime, counter, profileStorage: kodyStorage(), dueDayRules }, input);
}
