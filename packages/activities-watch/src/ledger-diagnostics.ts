/**
 * Redacted notes about a failed ledger answer, for the Kody log. A note has the HTTP status, the content type,
 * the length and the shape. The shape of a JSON answer has only keys from a fixed list, other keys become
 * `<key>`, and values become their type. The shape of an HTML answer has only tag names from a fixed list.
 * A note never has a value, a name, an identifier, an account number, an amount, a URL or a secret.
 */
import * as cheerio from "cheerio";

export interface ResponseLike {
  /** Absent when the text is a page that an earlier step kept. */
  status?: number;
  text: string;
  /** The `content-type` header. */
  contentType?: string;
}

const NOTE_LIMIT = 700;
const MAX_DEPTH = 6;
const UNKNOWN_KEY = "<key>";
const UNKNOWN_TAG = "x";

/** The keys of the ledger documents that the parsers read, and common envelope keys. Every other key is masked. */
const KNOWN_KEYS = new Set([
  "data", "items", "rows", "id", "agreements", "agreement", "balance", "plan", "paymentPlan", "made", "paymentsMade",
  "debtValue", "transfer", "value", "amount", "missingValue", "paymentMissingValue", "missing", "dateTo", "dueDate",
  "date", "paymentDate", "transferDate", "number", "agreementNumber", "symbol", "no", "nrb", "iban", "account",
  "accountNumber", "bankAccount", "bankAccountNumber", "nip", "recipientNip", "taxId", "recipientName", "receiverName",
  "payeeName", "recipient", "name", "status", "state", "error", "errors", "message", "code", "title", "detail",
  "success", "result", "results", "user", "users", "page", "perPage", "total", "count", "meta", "links",
  "id_userdata", "roles", "role", "permissions", "type", "children", "child", "school", "schools",
]);

/** A key with `agreement` in its name and only letters: `authIds` looks for it, and it cannot name a person. */
const AGREEMENT_KEY = /^[A-Za-z_]{0,30}agreement[A-Za-z_]{0,30}$/i;

const isKnownKey = (key: string): boolean => KNOWN_KEYS.has(key) || AGREEMENT_KEY.test(key);

const KNOWN_TAGS = new Set([
  "html", "head", "body", "title", "meta", "link", "script", "style", "noscript", "template", "div", "span", "p", "a",
  "b", "i", "u", "em", "strong", "small", "br", "hr", "img", "svg", "path", "ul", "ol", "li", "dl", "dt", "dd", "table",
  "thead", "tbody", "tfoot", "tr", "th", "td", "caption", "colgroup", "col", "form", "input", "button", "select",
  "option", "textarea", "label", "fieldset", "legend", "h1", "h2", "h3", "h4", "h5", "h6", "header", "footer", "nav",
  "main", "section", "article", "aside", "figure", "figcaption", "pre", "code", "blockquote", "iframe", "canvas",
  "picture", "source", "video", "audio", "details", "summary", "center", "font", "turbo-frame", "turbo-stream",
]);

/** The type of the content, from a short list. Parameters such as the charset are dropped. */
export function contentTypeMark(header: string | undefined): string {
  const base = (header ?? "").split(";")[0]?.trim().toLowerCase() ?? "";
  if (base === "") return "none";
  return /^(?:text|application|image)\/[a-z0-9.+-]{1,40}$/.test(base) ? base : "other";
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

function scalarType(value: unknown): string {
  return value === null ? "null" : typeof value;
}

/** The shape of all values at one place, as a text. Objects merge their keys, arrays merge their items. */
function shapeOf(values: readonly unknown[], depth: number): string {
  if (depth > MAX_DEPTH) return "…";
  const objects = values.filter(isRecord);
  const arrays = values.filter(Array.isArray);
  const scalars = values.filter((value) => typeof value !== "object" || value === null);
  const parts = [
    ...(objects.length > 0 ? [objectShape(objects, depth)] : []),
    ...(arrays.length > 0 ? [arrayShape(arrays, depth)] : []),
    ...[...new Set(scalars.map(scalarType))],
  ];
  return parts.join("|");
}

/** The values of the objects by key. A key that is not in the fixed list goes to `other`, with a count. */
function groupKeys(objects: readonly Record<string, unknown>[]): { known: Map<string, unknown[]>; other: unknown[] } {
  const known = new Map<string, unknown[]>();
  const other: unknown[] = [];
  for (const [key, value] of objects.flatMap((object) => Object.entries(object))) {
    if (isKnownKey(key)) known.set(key, [...(known.get(key) ?? []), value]);
    else other.push(value);
  }
  return { known, other };
}

function objectShape(objects: readonly Record<string, unknown>[], depth: number): string {
  const { known, other } = groupKeys(objects);
  const fields = [...known].map(([key, values]) => `${key}:${shapeOf(values, depth + 1)}`);
  if (other.length > 0) fields.push(`${UNKNOWN_KEY}x${other.length}:${shapeOf(other, depth + 1)}`);
  return `{${fields.join(",")}}`;
}

function arrayShape(arrays: readonly unknown[][], depth: number): string {
  const items = arrays.flat();
  return items.length === 0 ? "[]" : `[${shapeOf(items, depth + 1)}]x${items.length}`;
}

/** The shape of a parsed JSON value. */
export const jsonKeyShape = (value: unknown): string => shapeOf([value], 0);

/** The local view of a parsed node. It avoids the `domhandler` types. */
interface TagNode {
  type: string;
  name?: string;
  children?: TagNode[];
}

const isTag = (node: TagNode): boolean => node.type === "tag" || node.type === "script" || node.type === "style";
const tagMark = (name: string | undefined): string => (name !== undefined && KNOWN_TAGS.has(name.toLowerCase()) ? name.toLowerCase() : UNKNOWN_TAG);
const OPAQUE = new Set(["script", "style", "svg", "template"]);

function runs(parts: readonly string[]): string[] {
  const out: { part: string; count: number }[] = [];
  for (const part of parts) {
    const last = out.at(-1);
    if (last?.part === part) last.count += 1;
    else out.push({ part, count: 1 });
  }
  return out.map(({ part, count }) => (count > 1 ? `${part}*${count}` : part));
}

function tagShapeOf(node: TagNode, depth: number): string {
  const name = tagMark(node.name);
  const children = (node.children ?? []).filter(isTag);
  if (children.length === 0 || OPAQUE.has(name)) return name;
  if (depth >= MAX_DEPTH) return `${name}(…)`;
  return `${name}(${runs(children.map((child) => tagShapeOf(child, depth + 1))).join(",")})`;
}

/** The structural tag names of an HTML text. No attribute, no text. */
export function htmlTagShape(html: string): string {
  const document = /<html[\s>]|<!doctype/i.test(html);
  const root = cheerio.load(html, null, document).root().get(0) as TagNode | undefined;
  return runs((root?.children ?? []).filter(isTag).map((node) => tagShapeOf(node, 0))).join(",") || "none";
}

/** The parsed JSON of a text that looks like a JSON object or array, or undefined. */
function jsonOf(text: string): unknown {
  if (!text.startsWith("{") && !text.startsWith("[")) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return undefined;
  }
}

/** `json:<shape>`, `html:<shape>`, `text` or `empty`. */
export function responseShape(text: string): string {
  const trimmed = text.trim();
  if (trimmed === "") return "empty";
  const json = jsonOf(trimmed);
  if (json !== undefined) return `json:${jsonKeyShape(json)}`;
  return trimmed.includes("<") ? `html:${htmlTagShape(trimmed)}` : "text";
}

/** One note: the label, the status, the content type, the length and the shape. The label is a fixed word of the code. */
export function describeResponse(label: string, response: ResponseLike): string {
  const note = `${label}: status=${response.status ?? "none"} type=${contentTypeMark(response.contentType)} length=${response.text.length} shape=${responseShape(response.text)}`;
  return note.length > NOTE_LIMIT ? `${note.slice(0, NOTE_LIMIT)}…` : note;
}
