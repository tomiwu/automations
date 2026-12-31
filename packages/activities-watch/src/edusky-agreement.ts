/**
 * Pure parser of one Edusky agreement. It reads the agreement document (`ext/agreements/<id>`) and the
 * balance document (`ext/agreementinvoicesbalance`). It looks for the rows by key name in both documents
 * (and in a `balance` object inside them), so it does not depend on which document holds which part.
 * A shape that it does not know throws a `ShapeFailure` (a `LedgerReadFailure` with the outcome `error`) that carries a
 * privacy-safe shape record (key names and value classes, no value). It never guesses a value.
 */
import type { LedgerRowInput, LedgerTransfer } from "@automations/librus-data";
import { isValidNip, isValidNrb } from "@automations/shared";
import { isObject } from "./billing-redact-json.ts";
import { ShapeFailure, shapeRecord, type Documents, type ShapeSite } from "./ledger-shape.ts";
import { AMOUNT_TEXT, signedGrosze } from "./money.ts";

type Obj = Record<string, unknown>;

export interface ParsedAgreement {
  /** Lower case text of the agreement (not of its rows), to match it to an Account. */
  text: string;
  /** Charges and payments, without keys. */
  entries: LedgerRowInput[];
  /** Grosze of `debtValue`. */
  debt: number;
  transfer: LedgerTransfer | null;
  /** The `courseTitle` of the agreement document, or null. It is for the display name only. */
  courseTitle: string | null;
  /** The name of the organizer, only when the agreement document has one. */
  organizerName: string | null;
  /** The title of the entries of this agreement (the agreement number). */
  title: string;
}

/** The failure for a part that the parser does not know. */
const shapeError = (documents: Documents, site: ShapeSite): ShapeFailure => new ShapeFailure(shapeRecord(documents, site));

/** Makes the failure of one row: it knows the documents, the part, the place of the row and the row. */
type RowFail = () => ShapeFailure;

function textGrosze(text: string): number | null {
  const match = AMOUNT_TEXT.exec(text);
  return match ? signedGrosze(match) : null;
}

/** Grosze of a number (zloty) or of a text like `120,50 zł`. `null` when it is neither. */
export function groszeOf(value: unknown): number | null {
  if (typeof value === "number") return Number.isFinite(value) ? Math.round(value * 100) : null;
  return typeof value === "string" ? textGrosze(value) : null;
}

const dayOfText = (value: unknown): string | null => (typeof value === "string" ? (/^\d{4}-\d{2}-\d{2}/.exec(value)?.[0] ?? null) : null);

/**
 * The day of a date. It is a text that starts with `YYYY-MM-DD`, or a serialized date-time object whose `date` is such
 * a text. Any other value gives `null` (the row is then a shape error). It never guesses a date.
 */
const dayOf = (value: unknown): string | null => (isObject(value) ? dayOfText(value.date) : dayOfText(value));

/** The first value under one of the keys, compared without case. */
function pick(source: Obj, names: readonly string[]): unknown {
  const wanted = names.map((name) => name.toLowerCase());
  const key = Object.keys(source).find((candidate) => wanted.includes(candidate.toLowerCase()) && source[candidate] !== undefined && source[candidate] !== null);
  return key === undefined ? undefined : source[key];
}

/** The documents and the `balance` objects inside them. */
const sourcesOf = (documents: readonly Obj[]): Obj[] =>
  documents.flatMap((document) => [document, ...[document.balance].filter(isObject)]);

const firstValue = (sources: readonly Obj[], names: readonly string[]): unknown => sources.map((source) => pick(source, names)).find((value) => value !== undefined);

const rowsOf = (sources: readonly Obj[], names: readonly string[]): unknown[] | null => {
  const value = firstValue(sources, names);
  return Array.isArray(value) ? value : null;
};

const PLAN = ["plan", "paymentPlan"];
const MADE = ["made", "paymentsMade"];

const objectOf = (row: unknown): Obj => (isObject(row) ? row : {});

/** One entry. A row without a date or an amount is a shape error. An amount of zero gives no entry. */
function entryOf(kind: LedgerRowInput["kind"], title: string, date: unknown, amount: unknown, fail: RowFail): LedgerRowInput | null {
  const day = dayOf(date);
  const grosze = groszeOf(amount);
  if (day === null || grosze === null) throw fail();
  return grosze > 0 ? { date: day, kind, title, amount: grosze } : null;
}

/** One row of the plan. The charge is `value`, or the missing amount when the row has no value. */
function chargeOf(row: unknown, title: string, fail: RowFail): LedgerRowInput | null {
  const source = objectOf(row);
  const amount = pick(source, ["value", "amount"]) ?? pick(source, ["missingValue", "paymentMissingValue", "missing"]);
  return entryOf("charge", title, pick(source, ["dateTo", "dueDate", "date"]), amount, fail);
}

/** One made payment. The date is the payment date, or the transfer date when there is none. */
function paymentOf(row: unknown, title: string, fail: RowFail): LedgerRowInput | null {
  const source = objectOf(row);
  const date = pick(source, ["paymentDate", "date"]) ?? pick(source, ["transferDate"]);
  return entryOf("payment", title, date, pick(source, ["value", "amount"]), fail);
}

type RowReader = (row: unknown, fail: RowFail) => LedgerRowInput | null;

/** Reads each row of a list. A row that the reader does not know fails with its place in the list (counted from 1). */
function readRows(list: readonly unknown[], part: "plan row" | "payment row", documents: Documents, read: RowReader): (LedgerRowInput | null)[] {
  return list.map((row, index) => read(row, () => shapeError(documents, { part, row, index: index + 1, count: list.length })));
}

const present = (entry: LedgerRowInput | null): entry is LedgerRowInput => entry !== null;

const TITLE_KEYS = ["number", "agreementNumber", "symbol", "no"];

function titleOf(agreement: Obj): string {
  const number = pick(agreement, TITLE_KEYS);
  return typeof number === "string" && number.trim() ? number.trim() : String(agreement.id ?? "");
}

/** Every text value of the document, without the rows and the transfer data. Lower case. */
function textOf(value: unknown, skip: readonly string[] = [...PLAN, ...MADE, "transfer"]): string {
  if (typeof value === "string") return value.toLowerCase();
  if (Array.isArray(value)) return value.map((item) => textOf(item, skip)).join(" ");
  if (!isObject(value)) return "";
  return Object.entries(value)
    .filter(([key]) => !skip.includes(key))
    .map(([, item]) => textOf(item, skip))
    .join(" ");
}

/** The lower case text of the agreement document, without its rows. It matches the agreement to an Account. */
export const agreementText = (agreement: unknown): string => textOf(agreement);

const ACCOUNT_KEY = /^(nrb|iban|account|accountnumber|bankaccount|bankaccountnumber)$/i;

/** The text under the first account key, or `undefined`. */
const accountText = (value: Obj): string | undefined =>
  Object.entries(value).find((entry): entry is [string, string] => ACCOUNT_KEY.test(entry[0]) && typeof entry[1] === "string")?.[1];

function firstTransfer(values: readonly unknown[]): Obj | null {
  for (const value of values) {
    const found = transferObject(value);
    if (found) return found;
  }
  return null;
}

/** The first object (deep) with a text under an account key. */
function transferObject(value: unknown): Obj | null {
  if (Array.isArray(value)) return firstTransfer(value);
  if (!isObject(value)) return null;
  return accountText(value) === undefined ? firstTransfer(Object.values(value)) : value;
}

const digits = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value).replace(/^PL/i, "").replace(/\D/g, "") : "");

const textValue = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

/** The recipient, the NIP and the NRB. A NIP or NRB with a wrong checksum is dropped. */
export function transferOf(documents: readonly Obj[]): LedgerTransfer | null {
  const object = firstTransfer(documents);
  if (!object) return null;
  const nrb = digits(accountText(object));
  const nip = digits(pick(object, ["nip", "recipientNip", "taxId"]));
  return {
    recipientName: textValue(pick(object, ["recipientName", "receiverName", "payeeName", "recipient", "name"])),
    nip: isValidNip(nip) ? nip : null,
    account: isValidNrb(nrb) ? nrb : null,
  };
}

/** Grosze of `debtValue`. A missing value is 0 (the plan tells then). A value that is not an amount is a shape error. */
function debtOf(raw: unknown, documents: Documents): number {
  if (raw === undefined) return 0;
  const grosze = groszeOf(raw);
  if (grosze === null) throw shapeError(documents, { part: "debt" });
  return grosze;
}

/** The text under one of the keys of the agreement document, or null. No other request and no other document. */
function displayText(agreement: unknown, names: readonly string[]): string | null {
  return textValue(isObject(agreement) ? pick(agreement, names) : undefined);
}

/** Parses one agreement from its two documents. */
export function parseAgreement(agreement: unknown, balance: unknown): ParsedAgreement {
  const raw: Documents = { agreement, balance };
  const documents = [agreement, balance].filter(isObject);
  const sources = sourcesOf(documents);
  const plan = rowsOf(sources, PLAN);
  const debt = firstValue(sources, ["debtValue"]);
  if (plan === null && debt === undefined) throw shapeError(raw, { part: "plan and debt" });
  const title = titleOf(objectOf(agreement));
  const entries = [
    ...readRows(plan ?? [], "plan row", raw, (row, fail) => chargeOf(row, title, fail)),
    ...readRows(rowsOf(sources, MADE) ?? [], "payment row", raw, (row, fail) => paymentOf(row, title, fail)),
  ].filter(present);
  return {
    text: agreementText(agreement),
    entries,
    debt: debtOf(debt, raw),
    transfer: transferOf(documents),
    courseTitle: displayText(agreement, ["courseTitle"]),
    organizerName: displayText(agreement, ["organizerName"]),
    title,
  };
}
