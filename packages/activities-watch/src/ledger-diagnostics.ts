/**
 * The privacy-safe shape diagnostics of the Edusky ledger (#367). The scheduled read keeps the last 10 shape records of
 * unknown rows in the package storage (private, never in a log). `./ledger-diagnostics` returns them. A record holds key
 * names and value classes only (see `ledger-shape.ts`), with the time and the Account ID.
 */
import { checkKeys, inputObject } from "./exports.ts";
import { INPUT_KEYS } from "./input-contracts.ts";
import type { ShapeRecord } from "./ledger-shape.ts";

/** The package storage key of the records. */
export const DIAGNOSTICS_KEY = "ledger-diagnostics";

/** The number of records that the storage keeps. */
export const DIAGNOSTICS_MAX = 10;

/** The key-value storage of the package. `KodyStorage` of `@automations/shared/kody` fits it. */
export interface DiagnosticsStore {
  get(key: string): Promise<unknown>;
  set(key: string, value: string): Promise<unknown>;
}

export interface StoredShape {
  /** ISO time of the read. */
  at: string;
  accountId: string;
  shape: ShapeRecord;
}

function parseRecords(stored: unknown): StoredShape[] {
  const value = typeof stored === "string" ? (JSON.parse(stored) as unknown) : stored;
  return Array.isArray(value) ? (value as StoredShape[]) : [];
}

/** The stored records, the oldest first. A missing or damaged value gives an empty list. */
export async function loadShapes(store: DiagnosticsStore): Promise<StoredShape[]> {
  const stored = await store.get(DIAGNOSTICS_KEY);
  if (stored == null || stored === "") return [];
  try {
    return parseRecords(stored);
  } catch {
    return [];
  }
}

/** Adds one record and keeps the last 10. */
export async function saveShape(store: DiagnosticsStore, record: StoredShape): Promise<void> {
  const records = [...(await loadShapes(store)), record].slice(-DIAGNOSTICS_MAX);
  await store.set(DIAGNOSTICS_KEY, JSON.stringify(records));
}

export interface LedgerDiagnosticsResult {
  /** The stored records, the newest first. */
  records: StoredShape[];
}

/** Read-only export of the stored records. It reads the package storage only: no fetch, no login. It takes no input. */
export async function ledgerDiagnosticsExport(deps: { store: DiagnosticsStore }, input: unknown = {}): Promise<LedgerDiagnosticsResult> {
  checkKeys(inputObject(input), INPUT_KEYS["./ledger-diagnostics"]);
  return { records: (await loadShapes(deps.store)).reverse() };
}
