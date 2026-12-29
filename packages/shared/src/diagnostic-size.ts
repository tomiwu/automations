/**
 * Size limit for diagnostic exports (issue #351). Kody cuts a result at 102,400 bytes and the reader then loses the
 * end of it. `limitDiagnosticResult` keeps the serialized UTF-8 JSON below `DIAGNOSTIC_MAX_BYTES`.
 *
 * The result starts with `summary`: one small row for every account (label, status, page type, HTTP status). The
 * summary stays when the detailed data is reduced. Every account gets the same reduction level, so no account loses
 * more than another. A reduced result has `reduced: true` and `fullBytes`.
 */
export const DIAGNOSTIC_MAX_BYTES = 50_000;

/** One row of the summary. It is the first thing a reader sees. */
export interface AccountSummary {
  account: string;
  status?: string;
  pageType?: string;
  /** The first HTTP status that is not 2xx, or else the last HTTP status that the account shows. */
  http?: number;
}

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type Plain = { [key: string]: Json };

interface Level {
  chars: number;
  items: number;
}

/** From mild to hard: the text limit falls by 30 percent at each step. The first level that fits wins. */
const LEVELS: readonly Level[] = Array.from({ length: 18 }, (_, step) => {
  const chars = step === 17 ? 24 : Math.round(16_000 * 0.7 ** step);
  return { chars, items: Math.max(1, Math.round(chars / 20)) };
});
const SUMMARY_TEXT = 200;
const HTTP_FIELDS = ["billingStatus", "authStatus", "listStatus", "agreementStatus", "balanceStatus"];

export function utf8Bytes(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).length;
}

/** The first `max` UTF-16 units, without a split surrogate pair. A cut text ends with `<cut>`. */
export function cutText(text: string, max: number): string {
  if (text.length <= max) return text;
  const last = text.charCodeAt(max - 1);
  const end = last >= 0xd800 && last <= 0xdbff ? max - 1 : max;
  return `${text.slice(0, end)}<cut>`;
}

function shrinkEntries(object: Plain, level: Level): Plain {
  const entries = Object.entries(object);
  const out: Plain = {};
  for (const [key, item] of entries.slice(0, level.items)) out[cutText(key, level.chars)] = shrink(item, level);
  if (entries.length > level.items) out["<more>"] = entries.length - level.items;
  return out;
}

function shrinkList(list: Json[], level: Level): Json[] {
  const kept = list.slice(0, level.items).map((item) => shrink(item, level));
  return list.length > level.items ? [...kept, `<${list.length - level.items} more>`] : kept;
}

function shrink(value: Json, level: Level): Json {
  if (typeof value === "string") return cutText(value, level.chars);
  if (Array.isArray(value)) return shrinkList(value, level);
  if (value !== null && typeof value === "object") return shrinkEntries(value, level);
  return value;
}

function isPlain(value: unknown): value is Plain {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function statusNumbers(account: Plain): number[] {
  const own = HTTP_FIELDS.map((name) => account[name]);
  const upcoming = isPlain(account.upcoming) ? [account.upcoming.status] : [];
  const reads = Array.isArray(account.candidates) ? account.candidates.map((read) => (isPlain(read) ? read.status : undefined)) : [];
  return [...own, ...upcoming, ...reads].filter((item): item is number => typeof item === "number");
}

function httpOf(account: Plain): number | undefined {
  const numbers = statusNumbers(account);
  return numbers.find((code) => code < 200 || code >= 300) ?? numbers.at(-1);
}

function summarizeAccount(account: Plain, index: number): AccountSummary {
  const label = typeof account.account === "string" ? account.account : `account ${index + 1}`;
  const row: AccountSummary = { account: cutText(label, SUMMARY_TEXT) };
  if (typeof account.status === "string") row.status = cutText(account.status, SUMMARY_TEXT);
  if (typeof account.pageType === "string") row.pageType = cutText(account.pageType, SUMMARY_TEXT);
  const http = httpOf(account);
  if (http !== undefined) row.http = http;
  return row;
}

function accountsOf(data: Plain): Plain[] | null {
  const { accounts } = data;
  return Array.isArray(accounts) && accounts.every(isPlain) ? (accounts as Plain[]) : null;
}

/** Every top-level key stays. Its value is reduced to the level. */
function reduceTo(data: Plain, level: Level): Plain {
  const out: Plain = {};
  for (const [key, item] of Object.entries(data)) out[key] = shrink(item, level);
  return out;
}

function assemble(summary: AccountSummary[] | null, body: Plain, fullBytes?: number): Plain {
  const head: Plain = summary ? { summary: summary as unknown as Json } : {};
  return fullBytes === undefined ? { ...head, ...body } : { ...head, reduced: true, fullBytes, ...body };
}

/** The strongest reduction: the account rows keep their label only, because the summary has the rest. */
function barest(data: Plain, summary: AccountSummary[] | null): Plain {
  const body = reduceTo(data, LEVELS[LEVELS.length - 1]!);
  if (summary) body.accounts = summary.map((row) => ({ account: row.account }));
  return body;
}

/** The last resort, for a very long list of accounts: the first rows of the summary only. */
function summaryOnly(summary: AccountSummary[], fullBytes: number, max: number): Plain {
  let count = summary.length;
  let result: Plain;
  do {
    count = Math.floor(count / 2);
    result = { summary: summary.slice(0, count) as unknown as Json, reduced: true, fullBytes, omittedAccounts: summary.length - count };
  } while (count > 0 && utf8Bytes(result) > max);
  return result;
}

/** The first index in `0..count-1` for which `fits` is true, by binary search (a larger index gives a smaller result). */
function firstFit(count: number, fits: (index: number) => boolean): number | null {
  let low = 0;
  let high = count;
  while (low < high) {
    const middle = Math.floor((low + high) / 2);
    if (fits(middle)) high = middle;
    else low = middle + 1;
  }
  return low < count ? low : null;
}

/** The reduced result: the mildest level that fits, else the barest result, else the summary only. */
function reduced(data: Plain, summary: AccountSummary[] | null, fullBytes: number, max: number): Plain {
  const at = (index: number): Plain => assemble(summary, reduceTo(data, LEVELS[index]!), fullBytes);
  const fitting = firstFit(LEVELS.length, (index) => utf8Bytes(at(index)) <= max);
  if (fitting !== null) return at(fitting);
  const smallest = assemble(summary, barest(data, summary), fullBytes);
  return utf8Bytes(smallest) <= max || !summary ? smallest : summaryOnly(summary, fullBytes, max);
}

/**
 * Returns the result as plain JSON data, below `maxBytes` of UTF-8, with the summary of every account first.
 * The accounts are the `accounts` array of the result, when it has one.
 */
export function limitDiagnosticResult(result: object, maxBytes: number = DIAGNOSTIC_MAX_BYTES): Plain {
  const data = JSON.parse(JSON.stringify(result)) as Plain;
  const accounts = accountsOf(data);
  const summary = accounts ? accounts.map(summarizeAccount) : null;
  const full = assemble(summary, data);
  const fullBytes = utf8Bytes(full);
  return fullBytes <= maxBytes ? full : reduced(data, summary, fullBytes, maxBytes);
}
