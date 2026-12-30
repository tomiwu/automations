/**
 * Privacy-safe shape records of an organizer answer that the parser does not recognise (#367). A record holds
 * key names and value classes only. It never holds a value, an ID, a name, a number or an account number.
 */
import { isObject } from "./billing-redact-json.ts";
import { LedgerReadFailure } from "./ledger-failure.ts";
import { AMOUNT_PATTERN } from "./money.ts";

export type ValueClass = "null" | "boolean" | "number" | "array" | "object" | "string:date" | "string:amount" | "string:empty" | "string:text";

/** The part of an agreement that the parser did not recognise. */
export type ShapePart = "plan row" | "payment row" | "debt" | "plan and debt";

/** Key names (sorted) with the value class of each key. */
export type KeyClasses = Record<string, ValueClass>;

export interface ShapeRecord {
  service: "edusky";
  part: ShapePart;
  /** The place of the row in its list, counted from 1. `null` when the part is not a row. */
  rowIndex: number | null;
  rowCount: number | null;
  /** The class of the row itself. `null` when the part is not a row. */
  rowClass: ValueClass | null;
  /** The key names of the row and the class of each value. Empty when the part is not a row. */
  keys: KeyClasses;
  /** Depth 1 of the two documents: key names and value classes. `null` when the document is not an object. */
  documents: { agreement: KeyClasses | null; balance: KeyClasses | null };
}

const DATE_START = /^\d{4}-\d{2}-\d{2}/;
const AMOUNT_TEXT = new RegExp(`^\\s*${AMOUNT_PATTERN}\\s*(?:zł|PLN)?\\s*$`, "i");
/** A key name is cut to this size, and a record holds this number of keys at most. */
const KEY_MAX_CHARS = 40;
const KEYS_MAX = 60;

function stringClass(value: string): ValueClass {
  if (DATE_START.test(value)) return "string:date";
  if (AMOUNT_TEXT.test(value)) return "string:amount";
  return value.trim() === "" ? "string:empty" : "string:text";
}

function objectClass(value: unknown): ValueClass {
  if (value === null || value === undefined) return "null";
  return Array.isArray(value) ? "array" : "object";
}

/** The class of a value. It tells the type, and for a text only if it is a date, an amount, empty or other text. */
export function valueClass(value: unknown): ValueClass {
  if (typeof value === "string") return stringClass(value);
  if (typeof value === "number") return "number";
  return typeof value === "boolean" ? "boolean" : objectClass(value);
}

/** The key names (sorted) of an object with the class of each value. Not an object gives `null`. */
export function keyClasses(value: unknown): KeyClasses | null {
  if (!isObject(value)) return null;
  const names = Object.keys(value).sort().slice(0, KEYS_MAX);
  return Object.fromEntries(names.map((name) => [name.slice(0, KEY_MAX_CHARS), valueClass(value[name])]));
}

/** The documents of one agreement. */
export interface Documents {
  agreement: unknown;
  balance: unknown;
}

/** Where the parser stopped. `row` is the row that it did not recognise. */
export interface ShapeSite {
  part: ShapePart;
  row?: unknown;
  /** The place of the row, counted from 1, and the number of rows. */
  index?: number;
  count?: number;
}

/** The row part of a record. Empty for a part that is not a row. */
function rowPart(site: ShapeSite): Pick<ShapeRecord, "rowIndex" | "rowCount" | "rowClass" | "keys"> {
  if (site.index === undefined) return { rowIndex: null, rowCount: null, rowClass: null, keys: {} };
  return { rowIndex: site.index, rowCount: site.count ?? null, rowClass: valueClass(site.row), keys: keyClasses(site.row) ?? {} };
}

export function shapeRecord(documents: Documents, site: ShapeSite): ShapeRecord {
  return {
    service: "edusky",
    part: site.part,
    ...rowPart(site),
    documents: { agreement: keyClasses(documents.agreement), balance: keyClasses(documents.balance) },
  };
}

/** The key names of a record that the message shows: the row keys, or else the keys of both documents. */
function messageKeys(record: ShapeRecord): string[] {
  if (record.rowIndex !== null) return Object.keys(record.keys);
  return [...new Set([...Object.keys(record.documents.agreement ?? {}), ...Object.keys(record.documents.balance ?? {})])].sort();
}

function messageOf(record: ShapeRecord): string {
  const place = record.rowIndex === null ? record.part : `${record.part} ${record.rowIndex} of ${record.rowCount}`;
  const keys = messageKeys(record);
  return `Edusky agreement: unexpected shape, ${place} not recognised${keys.length > 0 ? ` (keys: ${keys.join(", ")})` : ""}`;
}

/** An agreement that the parser does not know. The outcome is `error`. It carries the shape record. */
export class ShapeFailure extends LedgerReadFailure {
  readonly shape: ShapeRecord;

  constructor(shape: ShapeRecord) {
    super("error", messageOf(shape));
    this.name = "ShapeFailure";
    this.shape = shape;
  }
}
