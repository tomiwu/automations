import { existsSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it, vi } from "vitest";

// An invented transfer profile in a fake package storage, for the run of `./transfer-profiles` below.
const FAKE_NRB = "61109010140000071219812874";
vi.mock("kody:runtime", () => ({
  packageContext: undefined,
  packageStorage: () => ({
    get: async () => JSON.stringify([{ accountId: "account-1", recipientName: "Example Recipient", nrb: FAKE_NRB, titleTemplate: "{childName}", recipientConfirmed: true, titleConfirmed: true }]),
  }),
}));

// Every entry file of a watcher package is a Kody export. Kody `search` shows only the JSDoc of the default
// function to a caller (#330). So the JSDoc must state the input contract, and the runtime key check must use
// the same key list. This test fails when an entry has no contract, an untyped `input: unknown`, or a key list that differs
// from the one the code checks.
const root = fileURLToPath(new URL("../../../", import.meta.url));
const packagesDir = join(root, "packages");

interface Entry {
  name: string;
  file: string;
}

interface Contracts {
  INPUT_KEYS: Record<string, readonly string[]>;
  OPEN_INPUT?: readonly string[];
}

const watchPackages = readdirSync(packagesDir).filter((name) => name.endsWith("-watch"));

function entriesOf(pkg: string): Entry[] {
  const manifest = JSON.parse(readFileSync(join(packagesDir, pkg, "package.json"), "utf8")) as {
    exports: Record<string, string>;
    kody?: { jobs?: Record<string, { entry: string }> };
  };
  const found = new Map<string, Entry>();
  for (const [name, file] of Object.entries(manifest.exports)) if (name !== ".") found.set(file, { name, file });
  for (const { entry } of Object.values(manifest.kody?.jobs ?? {})) {
    if (!found.has(entry)) found.set(entry, { name: `./${basename(entry, ".ts")}`, file: entry });
  }
  return [...found.values()];
}

interface DefaultFunction {
  jsdoc: string;
  parameter: string;
}

function defaultFunctionOf(source: string): DefaultFunction | undefined {
  const match = /(\/\*\*(?:(?!\*\/)[\s\S])*\*\/)\s*export default (?:async )?function\s+\w+\s*\(([^)]*)\)/.exec(source);
  return match ? { jsdoc: match[1] ?? "", parameter: match[2] ?? "" } : undefined;
}

const plainJsdoc = (jsdoc: string) =>
  jsdoc
    .split("\n")
    .map((line) => line.replace(/^\s*(\/\*\*|\*\/|\*)\s?/, "").replace(/\*\/\s*$/, ""))
    .join(" ")
    .replace(/\s+/g, " ")
    .replace(/`/g, "");

/** The `Input:` contract of a JSDoc: `none`, a list of keys, or free text for an open input. */
function documentedInput(jsdoc: string): { kind: "none" } | { kind: "keys"; keys: string[] } | { kind: "text" } | undefined {
  const text = plainJsdoc(jsdoc);
  const start = text.indexOf("Input:");
  if (start < 0) return undefined;
  const rest = text.slice(start + "Input:".length).trimStart();
  if (/^none\b/i.test(rest)) return { kind: "none" };
  if (!rest.startsWith("{")) return rest.length > 0 ? { kind: "text" } : undefined;
  return { kind: "keys", keys: topLevelKeys(rest) };
}

function topLevelKeys(text: string): string[] {
  const keys: string[] = [];
  let depth = 0;
  let index = 0;
  for (; index < text.length; index += 1) {
    const char = text[index];
    if (char === "{" || char === "[" || char === "(") depth += 1;
    if (char === "}" || char === "]" || char === ")") depth -= 1;
    if (depth === 0) break;
    if (depth === 1 && (char === "{" || char === ",")) {
      const key = /^\s*([A-Za-z_]\w*)\??\s*:/.exec(text.slice(index + 1));
      if (key?.[1]) keys.push(key[1]);
    }
  }
  return keys;
}

const sorted = (list: readonly string[]) => [...list].sort();

async function contractsOf(pkg: string): Promise<Contracts> {
  const url = pathToFileURL(join(packagesDir, pkg, "src", "input-contracts.ts")).href;
  return (await import(/* @vite-ignore */ url)) as Contracts;
}

describe.each(watchPackages)("export contracts of %s", (pkg) => {
  const entries = entriesOf(pkg);
  const rows = entries.map((entry) => {
    const found = defaultFunctionOf(readFileSync(join(packagesDir, pkg, entry.file), "utf8"));
    return [entry.name, found, documentedInput(found?.jsdoc ?? "")] as const;
  });

  it("has an input-contracts.ts that lists every entry once", async () => {
    const { INPUT_KEYS, OPEN_INPUT = [] } = await contractsOf(pkg);
    expect(sorted([...Object.keys(INPUT_KEYS), ...OPEN_INPUT])).toEqual(sorted(entries.map((entry) => entry.name)));
  });

  it.each(rows)("%s: the JSDoc states the input contract", (_name, found, contract) => {
    expect(found, "the entry has a default function with a JSDoc").toBeDefined();
    expect(contract, "the JSDoc has `Input: none` or `Input: { ... }`").toBeDefined();
  });

  it.each(rows)("%s: the input has a named type, not `unknown`", (name, found) => {
    const type = /:\s*([^=]+?)\s*(?:=.*)?$/.exec(found?.parameter ?? "")?.[1] ?? "";
    expect(type, "the parameter has a type").not.toBe("");
    expect(type).not.toBe("unknown");
    if (/^\w+$/.test(type) && type !== "Request") {
      const contracts = readFileSync(join(packagesDir, pkg, "src", "input-contracts.ts"), "utf8");
      expect(contracts, `${name}: input-contracts.ts exports ${type}`).toMatch(new RegExp(`export (?:interface|type) ${type}\\b`));
    }
  });

  it.each(rows)("%s: the JSDoc keys equal the keys that the runtime checks", async (name, _found, contract) => {
    const { INPUT_KEYS, OPEN_INPUT = [] } = await contractsOf(pkg);
    if (OPEN_INPUT.includes(name)) return expect(contract?.kind).toBe("text");
    const runtime = INPUT_KEYS[name] ?? [];
    const documented = contract?.kind === "keys" ? contract.keys : [];
    expect(contract?.kind).toBe(runtime.length === 0 ? "none" : "keys");
    expect(sorted(documented)).toEqual(sorted(runtime));
  });

  it.each(rows)("%s: a documented childId says it is a UUID from ./children", (_name, found, contract) => {
    if (contract?.kind !== "keys" || !contract.keys.includes("childId")) return;
    expect(plainJsdoc(found?.jsdoc ?? "")).toMatch(/childId[^.]*UUID[^.]*\.\/children[^.]*not a child name/i);
  });

  it("checks keys against the INPUT_KEYS lists, never against an inline list", () => {
    const inline = /\b(?:checkKeys|parseExportInput)\((?:[^,()]|\([^()]*\))*,\s*\[/;
    const offenders = codeFiles(join(packagesDir, pkg, "src")).filter((file) => inline.test(readFileSync(file, "utf8")));
    expect(offenders.map((file) => file.slice(packagesDir.length + 1))).toEqual([]);
  });
});

function codeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    const path = join(dir, item.name);
    if (item.isDirectory()) return item.name === "fixtures" || item.name === "test-fixtures" ? [] : codeFiles(path);
    return /\.ts$/.test(item.name) && !/\.test\.ts$|test-fixtures\.ts$/.test(item.name) ? [path] : [];
  });
}

// Read-only exports of `payments-watch` (#349). Each one is listed here with the answer to one question: may it return
// transfer data (the ZBP QR text)? Only `./payment-qr` may. A new read-only export fails the test until a person lists it.
const READ_ONLY_PAYMENT_EXPORTS: Record<string, { transferData: boolean }> = {
  "./stored-payments": { transferData: false },
  "./preview-payments": { transferData: false },
  "./deploy-smoke": { transferData: false },
  "./payments-consistency": { transferData: false },
  "./payment-qr": { transferData: true },
  "./transfer-profiles": { transferData: false },
  "./due-day-rules": { transferData: false },
};
const TRANSFER_DATA_MODULE = "qr-eligibility.ts";

/** The files that a file reaches through relative imports, the file itself included. */
function importClosure(file: string, seen = new Set<string>()): Set<string> {
  if (seen.has(file) || !existsSync(file)) return seen;
  seen.add(file);
  const source = readFileSync(file, "utf8");
  for (const match of source.matchAll(/(?:from|import)\s*\(?\s*["'](\.[^"']+\.ts)["']/g)) importClosure(resolve(dirname(file), match[1] ?? ""), seen);
  return seen;
}

describe("read-only exports of payments-watch", () => {
  const entries = entriesOf("payments-watch");
  const readOnly = entries.filter((entry) => /Read-only/i.test(defaultFunctionOf(readFileSync(join(packagesDir, "payments-watch", entry.file), "utf8"))?.jsdoc ?? ""));

  it("lists every read-only export", () => {
    expect(sorted(readOnly.map((entry) => entry.name))).toEqual(sorted(Object.keys(READ_ONLY_PAYMENT_EXPORTS)));
  });

  it.each(readOnly.map((entry) => [entry.name, entry.file] as const))("%s: reaches the QR text builder only when it is allowed", (name, file) => {
    const reached = [...importClosure(join(packagesDir, "payments-watch", file))].map((path) => basename(path));
    expect(reached.includes(TRANSFER_DATA_MODULE)).toBe(READ_ONLY_PAYMENT_EXPORTS[name]?.transferData);
  });

  it("./transfer-profiles returns the last 4 digits of the NRB only, never the full NRB or the recipient", async () => {
    const url = pathToFileURL(join(packagesDir, "payments-watch", "src", "entry", "transfer-profiles.ts")).href;
    const { default: transferProfiles } = (await import(/* @vite-ignore */ url)) as { default: () => Promise<unknown> };
    const text = JSON.stringify(await transferProfiles());
    expect(text).toContain(`"nrbLast4":"${FAKE_NRB.slice(-4)}"`);
    expect(text).not.toContain(FAKE_NRB);
    expect(text).not.toContain("Example Recipient");
  });

  it("lets only ./payment-qr return transfer data", () => {
    expect(Object.entries(READ_ONLY_PAYMENT_EXPORTS).filter(([, row]) => row.transferData).map(([name]) => name)).toEqual(["./payment-qr"]);
    expect(READ_ONLY_PAYMENT_EXPORTS["./stored-payments"]?.transferData).toBe(false);
  });
});
