/**
 * The title of a ZBP QR: `<agreement or payer ID> <child first name> <MM/YYYY>`.
 * The first Notification and the reminder use this one function, so they get the same title for the same Payment.
 */
import { cleanField } from "./zbp.ts";

const TITLE_MAX = 32;
const MONTH = /^(\d{4})-(0[1-9]|1[0-2])$/;

export interface QrTitleInput {
  /** Agreement or payer ID of the Fee. Without it, the title starts with the Fee title. */
  payerId?: string | null;
  /** Full name of the Child. Only the first word is used. */
  childName: string;
  /** Month of the Payment as `YYYY-MM`. */
  month: string;
  feeTitle: string;
  /** True: keep the head complete and add the month only if it fits in 32 characters. Default false. */
  exactTitle?: boolean;
}

function monthLabel(month: string): string {
  const match = MONTH.exec(month);
  return match ? `${match[2]}/${match[1]}` : "";
}

function firstName(name: string): string {
  return name.trim().split(/\s+/)[0] ?? "";
}

/** Cuts the head so that the month at the end stays complete. */
function fit(head: string, month: string): string {
  if (month === "") return cleanField(head, TITLE_MAX);
  return `${cleanField(head, TITLE_MAX - month.length - 1)} ${month}`.trim();
}

/** Keeps the head complete. Adds the month only if the whole title fits. */
function fitExact(head: string, month: string): string {
  const cleanHead = cleanField(head, TITLE_MAX);
  const withMonth = `${cleanHead} ${month}`;
  return month === "" || withMonth.length > TITLE_MAX ? cleanHead : withMonth;
}

export function buildQrTitle(input: QrTitleInput): string {
  const payerId = cleanField(input.payerId ?? "", TITLE_MAX);
  const head = payerId === "" ? input.feeTitle : `${payerId} ${firstName(input.childName)}`;
  const month = monthLabel(input.month);
  return input.exactTitle === true ? fitExact(head, month) : fit(head, month);
}
