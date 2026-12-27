/** The organizer-neutral format of a ledger that a reader saves in the Journal (kind `ledger`). */
export type LedgerEntryKind = "charge" | "payment";

export interface LedgerEntry {
  /** Stable for the same row across reads. */
  key: string;
  /** `YYYY-MM-DD`. */
  date: string;
  title: string;
  /** Grosze, more than 0. */
  amount: number;
  kind: LedgerEntryKind;
}

export interface LedgerBannerState {
  debt: boolean;
  debtAmount: number | null;
}

export interface LedgerTransfer {
  recipientName?: string | null;
  nip?: string | null;
  /** 26-digit NRB when available. */
  account?: string | null;
  /** Panel or online payment link. */
  paymentUrl?: string | null;
  /** True when the organizer accepts online payment only, so there is no QR. */
  payuOnly?: boolean;
}

export interface LedgerSnapshot {
  /** `activenow` now. `edusky` and `mondo` later. */
  service: string;
  accountId: string;
  banner: LedgerBannerState | null;
  /** Oldest first. Upcoming rows are included. */
  entries: LedgerEntry[];
  /** Grosze. A negative balance is a debt (for organizers that give a balance only). */
  balance?: number | null;
  transfer?: LedgerTransfer | null;
}

export type LedgerCheckOutcome = "ok" | "login_redirect" | "block" | "error";

/** Consecutive identical deterministic failures of one Account. The signature holds no page value. */
export interface LedgerFailureCount {
  signature: string;
  count: number;
}

/** A paused Account: the reads stop until a new deployment or seven days after `since`. */
export interface LedgerPause {
  /** ISO time of the pause. */
  since: string;
  /** The identifier of the deployment that paused the Account. */
  deployment: string;
}

/** The payload of a `LedgerChecked` event. */
export interface LedgerCheck {
  /** ISO time. */
  readAt: string;
  outcome: LedgerCheckOutcome;
  entries: number;
  /** Short sanitized reason when the outcome is not `ok`. It holds no secret and no page value. */
  error?: string;
  /** The count of identical deterministic failures, including this one. Absent after a success or another kind of failure. */
  failure?: LedgerFailureCount;
  /** Present while the Account is paused. A reader must treat a paused Account as "could not check". */
  pause?: LedgerPause;
}

export const ledgerStream = (accountId: string): string => `ledger:${accountId}`;
export const ledgerCheckStream = (accountId: string): string => `check:activities-watch:ledger:${accountId}`;

/** A row as a reader parses it, before it gets a key. */
export type LedgerRowInput = Omit<LedgerEntry, "key">;

const HASH_LENGTH = 12;

/** A short hex hash of a text (two 32-bit mixes). It is for keys only, not for security. */
export function shortHash(text: string): string {
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    a = Math.imul(a ^ code, 2654435761);
    b = Math.imul(b ^ code, 1597334677);
  }
  a = Math.imul(a ^ (a >>> 16), 2246822507) ^ Math.imul(b ^ (b >>> 13), 3266489909);
  b = Math.imul(b ^ (b >>> 16), 2246822507) ^ Math.imul(a ^ (a >>> 13), 3266489909);
  const hex = (value: number): string => (value >>> 0).toString(16).padStart(8, "0");
  return `${hex(a)}${hex(b)}`.slice(0, HASH_LENGTH);
}

/**
 * Gives each row its key: date, kind, amount, a short hash of the title, and for the second and later
 * identical row an occurrence index (`#2`, `#3`). The index counts in the order of the input.
 */
export function ledgerEntryKeys(rows: readonly LedgerRowInput[]): LedgerEntry[] {
  const seen = new Map<string, number>();
  return rows.map((row) => {
    const base = `${row.date}:${row.kind}:${row.amount}:${shortHash(row.title)}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    return { key: count === 1 ? base : `${base}#${count}`, ...row };
  });
}
