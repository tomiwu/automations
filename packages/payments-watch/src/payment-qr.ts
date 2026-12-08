/**
 * Builds the ZBP QR of one Payment from its Fee. The Notifier and the Dashboard preview use this one function,
 * so the title rule of `buildQrTitle` (#298) applies to both. The QR is built at request time. It is never stored.
 */
import type { Fee, Payment } from "@automations/librus-data";
import { buildQrTitle } from "./qr-title.ts";
import { buildZbpQr, type ZbpQr } from "./zbp.ts";

export interface PaymentQr {
  qr: ZbpQr;
  /** The title field of the QR text. */
  title: string;
}

export async function buildPaymentQr(fee: Fee, payment: Payment, childName: string): Promise<PaymentQr> {
  const title = buildQrTitle({ payerId: fee.payerId, childName, month: payment.month, feeTitle: fee.title });
  const qr = await buildZbpQr({ nip: fee.nip ?? "", nrb: fee.account, amountGrosze: payment.amount, recipient: fee.recipientName, title });
  return { qr, title };
}
