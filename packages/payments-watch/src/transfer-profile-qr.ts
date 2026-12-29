/** How a transfer profile (#363) gives the transfer data of a derived Payment, and the reason when it gives none. */
import { monthLabel } from "./qr-title.ts";
import type { PaymentMethod, QrEligibilityInput, QrUnavailableReason } from "./qr-eligibility.ts";
import { PLACEHOLDER, type TransferProfile } from "./transfer-profiles.ts";
import { cleanField } from "./zbp.ts";

const TITLE_MAX = 32;
const MONTH_NAMES = [
  "stycznia", "lutego", "marca", "kwietnia", "maja", "czerwca", "lipca", "sierpnia", "września", "października", "listopada", "grudnia",
];

/** A stored profile, or the marker of a stored profile that fails the checks. */
export type ProfileEntry = TransferProfile | "invalid";

export interface ProfileContext {
  /** Full name of the Child. */
  childName: string;
  /** Month of the Payment as `YYYY-MM`. */
  month: string;
}

/** The method and the transfer data of a Payment, and the reason for no QR when a profile gives none. */
export interface TransferPlan {
  method: PaymentMethod;
  transfer: QrEligibilityInput["transfer"];
  blocked?: QrUnavailableReason;
}

export const NO_TRANSFER: QrEligibilityInput["transfer"] = { nip: "", nrb: "", recipient: "", title: "" };

const blocked = (method: PaymentMethod, reason: QrUnavailableReason): TransferPlan => ({ method, transfer: NO_TRANSFER, blocked: reason });

const monthName = (month: string): string => MONTH_NAMES[Number(month.slice(5, 7)) - 1] ?? "";

const clean = (value: string | undefined): string => (value ?? "").trim().replace(/\s+/g, " ");

function valuesOf(profile: TransferProfile, context: ProfileContext): Record<string, string> {
  return {
    childName: clean(context.childName),
    payerId: clean(profile.payerId),
    group: clean(profile.group),
    monthName: monthName(context.month),
    "MM/YYYY": monthLabel(context.month),
  };
}

/** The title from the template, or undefined when a placeholder has no value. It invents no value. */
function renderTitle(profile: TransferProfile, context: ProfileContext): string | undefined {
  const values = valuesOf(profile, context);
  const names = [...profile.titleTemplate.matchAll(PLACEHOLDER)].map((match) => match[1] ?? "");
  if (names.some((name) => !values[name])) return undefined;
  return cleanField(profile.titleTemplate.replace(PLACEHOLDER, (_match, name: string) => values[name] ?? ""), Infinity);
}

function readyOf(profile: TransferProfile, title: string): TransferPlan {
  if (title === "" || title.length > TITLE_MAX) return blocked("bank_transfer", "invalid_transfer_data");
  return { method: "bank_transfer", transfer: { nip: profile.nip ?? "", nrb: profile.nrb, recipient: profile.recipientName, title } };
}

/**
 * The transfer data of a profile. A confirmed profile gives a bank transfer, whatever `payuOnly` says. An unconfirmed
 * profile, or a title with a missing value, gives `unconfirmed_transfer_data`. A title that is empty or longer than 32
 * characters gives `invalid_transfer_data`: this code never cuts an organizer title.
 */
export function resolveProfile(entry: ProfileEntry, context: ProfileContext): TransferPlan {
  if (entry === "invalid") return blocked("unknown", "invalid_transfer_data");
  const title = entry.recipientConfirmed && entry.titleConfirmed ? renderTitle(entry, context) : undefined;
  return title === undefined ? blocked("unknown", "unconfirmed_transfer_data") : readyOf(entry, title);
}

/** The profiles by Account ID. An invalid stored profile keeps its place, so the Account gets no QR. */
export function indexProfiles(loaded: { valid: readonly TransferProfile[]; invalid: readonly string[] }): Map<string, ProfileEntry> {
  const entries: [string, ProfileEntry][] = [...loaded.invalid.map((id): [string, ProfileEntry] => [id, "invalid"]), ...loaded.valid.map((profile): [string, ProfileEntry] => [profile.accountId, profile])];
  return new Map(entries);
}
