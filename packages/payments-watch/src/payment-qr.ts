import type { Fee, Payment } from "@automations/librus-data";
import { buildQrTitle } from "./qr-title.ts";
import { buildZbpQr, isValidNrb, type ZbpQr } from "./zbp.ts";

/** Builds the ZBP QR for a Payment at request time, with the same title rule as the Notifier. */
export async function buildPaymentZbpQr(fee: Fee, childName: string, payment: Payment): Promise<ZbpQr> {
  const title = buildQrTitle({ payerId: fee.payerId, childName, month: payment.month, feeTitle: fee.title, exactTitle: fee.exactTitle });
  return buildZbpQr({ nip: fee.nip ?? "", nrb: fee.account, amountGrosze: payment.amount, recipient: fee.recipientName, title });
}

/** True when the Fee can give a QR code: the organizer does not take online payment only, and the NRB is valid. */
export const canBuildQr = (fee: Fee): boolean => fee.payuOnly !== true && isValidNrb(fee.account);

/** Like `buildPaymentZbpQr`, but gives null (never throws) when the Fee cannot give a QR code. */
export async function tryBuildPaymentZbpQr(fee: Fee, childName: string, payment: Payment): Promise<ZbpQr | null> {
  if (!canBuildQr(fee)) return null;
  try {
    return await buildPaymentZbpQr(fee, childName, payment);
  } catch {
    return null;
  }
}
