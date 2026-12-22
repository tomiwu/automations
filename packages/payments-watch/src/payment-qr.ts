import type { Fee, Payment } from "@automations/librus-data";
import { buildQrTitle } from "./qr-title.ts";
import { buildZbpQr, type ZbpQr } from "./zbp.ts";

/** Builds the ZBP QR for a Payment at request time, with the same title rule as the Notifier. */
export async function buildPaymentZbpQr(fee: Fee, childName: string, payment: Payment): Promise<ZbpQr> {
  const title = buildQrTitle({ payerId: fee.payerId, childName, month: payment.month, feeTitle: fee.title, exactTitle: fee.exactTitle });
  return buildZbpQr({ nip: fee.nip ?? "", nrb: fee.account, amountGrosze: payment.amount, recipient: fee.recipientName, title });
}