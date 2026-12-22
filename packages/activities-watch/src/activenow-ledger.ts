import * as cheerio from "cheerio";
import { ledgerEntryKeys } from "@automations/librus-data";
import type { LedgerSnapshot } from "@automations/librus-data";
import { ActiveNowLoginRedirectError, checked, loginRejected, openActiveNowPanel } from "./activenow-source.ts";
import type { Http } from "./http.ts";

const AMOUNT = /(\d[\d\s ]*)(?:[,.](\d{1,2}))?/;

function grosze(text: string): number | undefined {
  const match = AMOUNT.exec(text);
  if (!match) return undefined;
  const whole = Number((match[1] ?? "").replace(/\D/g, ""));
  return whole * 100 + Number((match[2] ?? "").padEnd(2, "0"));
}


type Row = ReturnType<cheerio.CheerioAPI>;

export type LedgerKind = "charge" | "payment";

export interface LedgerRow {
  date: string;
  title: string;
  /** Absolute amount in grosze. */
  amount: number;
  kind: LedgerKind;
}

export interface LedgerBanner {
  debt: boolean;
  /** Grosze from the debt heading, when present. */
  debtAmount?: number;
}

export interface ParsedLedger {
  rows: LedgerRow[];
  banner: LedgerBanner;
}

const TABLE_MISSING = "ActiveNow settlements: table not found (site changed?)";
const HEADER_MISSING = "ActiveNow settlements: table header not found (site changed?)";
const ROW_MISMATCH = "ActiveNow settlements: desktop and mobile row counts differ (site changed?)";
const COLOUR_SIGN = "ActiveNow settlements: amount colour and sign disagree";

function must<T>(value: T | undefined | null): T {
  if (value === undefined || value === null) throw new Error(COLOUR_SIGN);
  return value;
}

const SETTLEMENTS_TABLE = "/client_panel/settlements/table?future_only=true";
const TABLE_TARGET = "[data-client-panel-page-settlements-target=table]";

const POLISH_MONTHS: Record<string, number> = {
  stycznia: 1,
  lutego: 2,
  marca: 3,
  kwietnia: 4,
  maja: 5,
  czerwca: 6,
  lipca: 7,
  sierpnia: 8,
  września: 9,
  października: 10,
  listopada: 11,
  grudnia: 12,
};

function pad2(value: number): string {
  return String(value).padStart(2, "0");
}

/** Parses a Polish date, `DD.MM.YYYY`, or ISO `YYYY-MM-DD`. */
export function parseLedgerDate(text: string): string | undefined {
  const trimmed = text.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) return trimmed;
  const dotted = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(trimmed);
  if (dotted) return `${dotted[3]}-${pad2(Number(dotted[2]))}-${pad2(Number(dotted[1]))}`;
  const polish = /^(\d{1,2})\s+([a-ząćęłńóśźż]+)\s+(\d{4})$/i.exec(trimmed);
  if (!polish) return undefined;
  const month = POLISH_MONTHS[polish[2]!.toLowerCase()];
  if (!month) return undefined;
  return `${polish[3]}-${pad2(month)}-${pad2(Number(polish[1]))}`;
}

/** -1 or +1 for an explicit sign, 0 for an amount without a sign. Undefined when the text has no amount. */
function amountSign(text: string): number | undefined {
  const trimmed = text.trim();
  if (grosze(trimmed) === undefined) return undefined;
  if (/^[-−–]/.test(trimmed)) return -1;
  if (trimmed.startsWith("+")) return 1;
  return 0;
}

/** The class tokens of an element. Tailwind variants such as `[&.danger]:border-red` are tokens of their own. */
const tokensOf = (classes: string): Set<string> => new Set(classes.split(/\s+/).filter(Boolean));

/** Visible for tests: the colour token of a pill or mobile amount line. */
export function ledgerColourOf(classes: string, mobileTextClass: string): "red" | "green" | null {
  const parts = classes.split(/\s+/).filter(Boolean);
  const last = parts[parts.length - 1];
  if (last === "red" || last === "green") return last;
  if (mobileTextClass.includes("text-red")) return "red";
  if (mobileTextClass.includes("text-green")) return "green";
  return null;
}

/** The colour decides. An explicit sign that contradicts the colour is an error; an amount without a sign is fine. */
function kindOf(colour: "red" | "green", sign: number): LedgerKind {
  const kind: LedgerKind = colour === "red" ? "charge" : "payment";
  const contradiction = kind === "charge" ? 1 : -1;
  if (sign === contradiction) throw new Error(COLOUR_SIGN);
  return kind;
}

function isDesktopDataRow(classes: string): boolean {
  const tokens = tokensOf(classes);
  return tokens.has("hidden") && tokens.has("desktop:flex") && tokens.has("items-start") && !tokens.has("w-full");
}

function isMobileCard(classes: string): boolean {
  const tokens = tokensOf(classes);
  return tokens.has("desktop:hidden") && tokens.has("rounded-xl");
}

function hasHeader($: cheerio.CheerioAPI, root: Row): boolean {
  const header = root
    .find("div")
    .toArray()
    .find((node) => {
      const el = $(node);
      const tokens = tokensOf(el.attr("class") ?? "");
      return tokens.has("desktop:flex") && tokens.has("w-full") && tokens.has("label");
    });
  if (!header) return false;
  const text = $(header).text();
  return text.includes("Data") && text.includes("Tytuł") && text.includes("Kwota");
}

function desktopRows($: cheerio.CheerioAPI, root: Row): Row[] {
  return root
    .find("div")
    .toArray()
    .filter((node) => isDesktopDataRow($(node).attr("class") ?? ""))
    .map((node) => $(node));
}

function mobileRows($: cheerio.CheerioAPI, root: Row): Row[] {
  return root
    .find("div")
    .toArray()
    .filter((node) => isMobileCard($(node).attr("class") ?? ""))
    .map((node) => $(node));
}

function ledgerRowFromParts(dateText: string, title: string, amountText: string, classes: string): LedgerRow {
  const sign = must(amountSign(amountText));
  const colour = must(ledgerColourOf(classes, ""));
  const amount = must(grosze(amountText));
  const date = must(parseLedgerDate(dateText));
  return { date, title, amount: Math.abs(amount), kind: kindOf(colour, sign) };
}

function rowFromDesktop($: cheerio.CheerioAPI, row: Row): LedgerRow {
  const parts = row.children("div");
  const pill = parts.eq(2);
  const amountText = pill.find("p").first().text() || pill.text();
  return ledgerRowFromParts(parts.eq(0).text().trim(), parts.eq(1).text().trim(), amountText, pill.attr("class") ?? "");
}

/**
 * The overdue banner. Its class list always has the variant token `[&.danger]:border-red`; only the plain token
 * `danger` means a debt.
 */
function parseBanner($: cheerio.CheerioAPI): LedgerBanner {
  const el = $('[data-controller*="settlements"] div.group').filter((_, node) => tokensOf($(node).attr("class") ?? "").has("rounded-xl")).first();
  const debt = tokensOf(el.attr("class") ?? "").has("danger");
  const heading = el.find("h3.font-semibold").first().text().trim();
  const debtAmount = debt && heading ? grosze(heading) : undefined;
  return { debt, debtAmount: debtAmount === undefined ? undefined : Math.abs(debtAmount) };
}

function tableRoot($: cheerio.CheerioAPI, fragment: boolean): Row {
  const target = $(TABLE_TARGET);
  if (target.length > 0) return target.first();
  // The upcoming table answer is the inner HTML of the table target (ReplaceHTML.fetchAndUpdate), so it has no target.
  if (fragment) return $.root();
  throw new Error(TABLE_MISSING);
}

/**
 * Pure parser for the settlements page, or (`fragment`) for the answer of `/client_panel/settlements/table`.
 * A fragment needs no header when it has no rows.
 */
export function parseLedger(html: string, fragment = false): ParsedLedger {
  const $ = cheerio.load(html);
  const root = tableRoot($, fragment);
  const desktopCount = desktopRows($, root).length;
  if (!hasHeader($, root) && !(fragment && desktopCount === 0)) throw new Error(HEADER_MISSING);
  const desktop = desktopRows($, root);
  const mobile = mobileRows($, root);
  if (desktop.length !== mobile.length) throw new Error(ROW_MISMATCH);
  return { rows: desktop.map((row) => rowFromDesktop($, row)), banner: parseBanner($) };
}

function sameRow(a: LedgerRow, b: LedgerRow): boolean {
  return a.date === b.date && a.title === b.title && a.amount === b.amount && a.kind === b.kind;
}

/**
 * Adds the rows of `extra` that are not in `base`. Each row of `base` covers at most one equal row of `extra`,
 * so two real identical rows in the answer stay two rows.
 */
export function mergeLedgerRows(base: readonly LedgerRow[], extra: readonly LedgerRow[]): LedgerRow[] {
  const unmatched = [...base];
  const merged = [...base];
  for (const row of extra) {
    const index = unmatched.findIndex((existing) => sameRow(existing, row));
    if (index >= 0) unmatched.splice(index, 1);
    else merged.push(row);
  }
  return merged;
}

function settlementsHref(html: string, origin: string): string {
  const $ = cheerio.load(html);
  const link = $("a")
    .toArray()
    .find((node) => $(node).text().toLowerCase().includes("rozliczenia"));
  if (!link) throw new Error("ActiveNow settlements: Rozliczenia link not found (site changed?)");
  const href = $(link).attr("href");
  if (!href) throw new Error("ActiveNow settlements: Rozliczenia link not found (site changed?)");
  return new URL(href, origin).toString();
}


export interface ActiveNowLedgerLogin {
  login: string;
  password: string;
}

export interface ActiveNowLedgerOptions {
  /** The page of the panel of a session that is open already. Without it the reader logs in. */
  panel?: string;
}

/** The snapshot of the ledger without the fields of the Account. */
export type ActiveNowLedgerRead = Omit<LedgerSnapshot, "accountId">;

const byDate = (a: LedgerRow, b: LedgerRow): number => a.date.localeCompare(b.date);

/** Like `checked`, and a login form instead of the page gives the typed redirect error. */
async function checkedPage(http: Http, url: string, init?: Parameters<typeof checked>[2]): Promise<string> {
  const page = await checked(http, url, init);
  if (loginRejected(page.text)) throw new ActiveNowLoginRedirectError();
  return page.text;
}

async function panelOf(http: Http, origin: string, secrets: ActiveNowLedgerLogin | null, profile: string | null, options: ActiveNowLedgerOptions): Promise<string> {
  if (options.panel === undefined && secrets === null) throw new Error("ActiveNow settlements: no login and no open session");
  const panel = options.panel ?? (await openActiveNowPanel(http, origin, secrets!, profile));
  if (loginRejected(panel)) throw new ActiveNowLoginRedirectError();
  return panel;
}

/**
 * Reads the settlements page and the upcoming table of one profile on one session. With `options.panel` it
 * uses the session of the Sessions step and sends no login request. A login form at any step throws
 * `ActiveNowLoginRedirectError`, never an empty snapshot.
 */
export async function readActiveNowLedger(
  http: Http,
  origin: string,
  secrets: ActiveNowLedgerLogin | null,
  profile: string | null,
  options: ActiveNowLedgerOptions = {},
): Promise<ActiveNowLedgerRead> {
  const panel = await panelOf(http, origin, secrets, profile, options);
  const current = parseLedger(await checkedPage(http, settlementsHref(panel, origin)));
  const table = await checkedPage(http, `${origin}${SETTLEMENTS_TABLE}`, { headers: { "x-requested-with": "XMLHttpRequest" } });
  const rows = mergeLedgerRows(current.rows, parseLedger(table, true).rows).sort(byDate);
  return {
    service: "activenow",
    banner: { debt: current.banner.debt, debtAmount: current.banner.debtAmount ?? null },
    entries: ledgerEntryKeys(rows),
    transfer: { paymentUrl: `${origin}/client_panel/settlements`, payuOnly: true },
  };
}
