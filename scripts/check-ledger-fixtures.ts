/**
 * npm run check:ledger-fixtures
 * Guards the ledger parsers of activities-watch against fixtures that differ from the live sites.
 * 1. Each ledger fixture has the structure of the live page (ActiveNow: a nested pill in the third column;
 *    Mondo: `saldo` with `PLN` and the text of the last payment).
 * 2. The real parsers read each fixture to the expected rows or balance.
 * 3. `activenow-ledger.ts` uses `COLOUR_SIGN` only for a contradiction between colour and sign.
 * It exits with 1 and names each problem.
 */
import { readdirSync, readFileSync } from "node:fs";
import * as cheerio from "cheerio";
import { parseLedger } from "../packages/activities-watch/src/activenow-ledger.ts";
import { parseSaldo } from "../packages/activities-watch/src/mondo-ledger.ts";

const SRC = new URL("../packages/activities-watch/src/", import.meta.url);
const FIXTURES = new URL("fixtures/", SRC);

type Row = { date: string; title: string; amount: number; kind: "charge" | "payment" };

const ACTIVENOW: Record<string, { fragment: boolean; rows: Row[] }> = {
  "activenow-settlements.html": {
    fragment: false,
    rows: [
      { date: "2026-04-01", title: "Monthly tuition April", amount: 15000, kind: "charge" },
      { date: "2026-04-10", title: "Bank transfer April", amount: 15000, kind: "payment" },
      { date: "2026-05-01", title: "Monthly tuition May", amount: 20000, kind: "charge" },
    ],
  },
  "activenow-settlements-table-future.html": {
    fragment: true,
    rows: [{ date: "2026-06-01", title: "Monthly tuition June", amount: 20000, kind: "charge" }],
  },
};

const MONDO: Record<string, number> = { "mondo-saldo.html": -5000 };

const tokens = (classes: string | undefined): string[] => (classes ?? "").split(/\s+/).filter(Boolean);

function activeNowStructure(name: string, html: string): string[] {
  const $ = cheerio.load(html);
  const rows = $("div")
    .toArray()
    .filter((node) => {
      const t = tokens($(node).attr("class"));
      return t.includes("hidden") && t.includes("desktop:flex") && t.includes("items-start") && !t.includes("w-full");
    });
  if (rows.length === 0) return [`${name}: no desktop row found`];
  return rows.flatMap((row, index) => {
    const third = $(row).children("div").eq(2);
    const nested = third.children("div").filter((_, pill) => tokens($(pill).attr("class")).includes("rounded-full"));
    return nested.length > 0 ? [] : [`${name}: desktop row ${index + 1} has no nested pill (div > div.rounded-full) in the third column`];
  });
}

function mondoStructure(name: string, html: string): string[] {
  const text = cheerio.load(html).root().text();
  const problems: string[] = [];
  if (!/saldo\s*[-+−–]?\s*\d[\d\s]*[,.]\d{2}\s*PLN/i.test(text)) problems.push(`${name}: no "saldo <amount> PLN" text`);
  if (!/Ostatnia płatność:\s*\d[\d\s]*[,.]\d{2}\s*PLN/.test(text)) problems.push(`${name}: no "Ostatnia płatność: <amount> PLN" text`);
  return problems;
}

function parses<T>(name: string, read: () => T, expected: T): string[] {
  try {
    const actual = read();
    return JSON.stringify(actual) === JSON.stringify(expected)
      ? []
      : [`${name}: parsed ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}`];
  } catch (error) {
    return [`${name}: parser threw: ${error instanceof Error ? error.message : String(error)}`];
  }
}

const readFixture = (name: string): string => readFileSync(new URL(name, FIXTURES), "utf8");
const fixtureNames = (prefix: string): string[] => readdirSync(FIXTURES).filter((n) => n.startsWith(prefix) && n.endsWith(".html"));

function activeNowProblems(name: string): string[] {
  const known = ACTIVENOW[name];
  if (!known) return [`${name}: no expected rows in scripts/check-ledger-fixtures.ts`];
  const html = readFixture(name);
  return [...activeNowStructure(name, html), ...parses(name, () => parseLedger(html, known.fragment).rows, known.rows)];
}

function mondoProblems(name: string): string[] {
  const expected = MONDO[name];
  if (expected === undefined) return [`${name}: no expected balance in scripts/check-ledger-fixtures.ts`];
  const html = readFixture(name);
  return [...mondoStructure(name, html), ...parses(name, () => parseSaldo(html), expected)];
}

/** `COLOUR_SIGN` may appear in its definition and in `kindOf` only, never for a missing date, amount or colour. */
function colourSignProblems(source: string): string[] {
  const uses = [...source.matchAll(/COLOUR_SIGN/g)];
  const kindOf = /function kindOf[\s\S]*?\n}\n/.exec(source)?.[0] ?? "";
  const inKindOf = [...kindOf.matchAll(/COLOUR_SIGN/g)].length;
  const problems: string[] = [];
  if (uses.length !== 1 + inKindOf) problems.push("activenow-ledger.ts: COLOUR_SIGN is used outside kindOf");
  if (inKindOf === 0) problems.push("activenow-ledger.ts: kindOf does not use COLOUR_SIGN for a contradiction");
  if (/\bmust\s*\(/.test(source)) problems.push("activenow-ledger.ts: a catch-all must() helper is back");
  return problems;
}

const activeNowFixtures = fixtureNames("activenow-settlements");
const mondoFixtures = fixtureNames("mondo-saldo");
const problems = [
  ...activeNowFixtures.flatMap(activeNowProblems),
  ...mondoFixtures.flatMap(mondoProblems),
  ...colourSignProblems(readFileSync(new URL("activenow-ledger.ts", SRC), "utf8")),
];
if (activeNowFixtures.length === 0 || mondoFixtures.length === 0) problems.push("a ledger fixture group is empty");

if (problems.length > 0) {
  for (const problem of problems) console.error(`check:ledger-fixtures: ${problem}`);
  console.error(`check:ledger-fixtures: FAILED (${problems.length} problems)`);
  process.exit(1);
}
console.log("check:ledger-fixtures: all ledger fixtures match the live shape and parse");
