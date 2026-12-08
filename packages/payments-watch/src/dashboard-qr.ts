/** The QR preview of the Dashboard: one inline PNG for each pending Payment, built at request time. */
import type { Fee, Payment } from "@automations/librus-data";
import { buildPaymentQr } from "./payment-qr.ts";

export interface QrPreview {
  /** `data:image/png;base64,...`. */
  dataUrl: string;
  /** The title field of the QR text. */
  title: string;
}

export interface QrSources {
  fees: readonly Fee[];
  payments: readonly Payment[];
  children: readonly { id: string; name: string }[];
}

const CHUNK = 0x8000;

export function pngDataUrl(png: Uint8Array): string {
  let binary = "";
  for (let offset = 0; offset < png.length; offset += CHUNK) binary += String.fromCharCode(...png.subarray(offset, offset + CHUNK));
  return `data:image/png;base64,${btoa(binary)}`;
}

interface Subject {
  fee: Fee;
  payment: Payment;
  childName: string;
}

function subjectOf(paymentId: string, sources: QrSources): Subject | null {
  const payment = sources.payments.find((candidate) => candidate.id === paymentId);
  const fee = sources.fees.find((candidate) => candidate.id === payment?.feeId);
  const child = sources.children.find((candidate) => candidate.id === fee?.childId);
  return payment && fee && child ? { fee, payment, childName: child.name } : null;
}

async function previewOf({ fee, payment, childName }: Subject): Promise<QrPreview | null> {
  try {
    const { qr, title } = await buildPaymentQr(fee, payment, childName);
    return { dataUrl: pngDataUrl(qr.png), title };
  } catch {
    return null;
  }
}

/** The preview of a pending Payment, or null when the Payment, the Fee or the Child is unknown or the QR cannot be built. */
export async function qrPreviewOf(paymentId: string, sources: QrSources): Promise<QrPreview | null> {
  const subject = subjectOf(paymentId, sources);
  return subject?.payment.status === "pending" ? previewOf(subject) : null;
}
