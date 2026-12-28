import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, expect, it } from "vitest";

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
  const source = (entry: Entry) => readFileSync(join(packagesDir, pkg, entry.file), "utf8");

  it("has an input-contracts.ts that lists every entry once", async () => {
    const { INPUT_KEYS, OPEN_INPUT = [] } = await contractsOf(pkg);
    expect(sorted([...Object.keys(INPUT_KEYS), ...OPEN_INPUT])).toEqual(sorted(entries.map((entry) => entry.name)));
  });

  it.each(entries.map((entry) => [entry.name, entry] as const))("%s: the JSDoc states the input contract", (_name, entry) => {
    const found = defaultFunctionOf(source(entry));
    expect(found, "the entry has a default function with a JSDoc").toBeDefined();
    const contract = documentedInput(found?.jsdoc ?? "");
    expect(contract, "the JSDoc has `Input: none` or `Input: { ... }`").toBeDefined();
  });

  it.each(entries.map((entry) => [entry.name, entry] as const))("%s: the input has a named type, not `unknown`", async (name, entry) => {
    const found = defaultFunctionOf(source(entry));
    const type = /:\s*([^=]+?)\s*(?:=.*)?$/.exec(found?.parameter ?? "")?.[1] ?? "";
    expect(type, "the parameter has a type").not.toBe("");
    expect(type).not.toBe("unknown");
    if (/^\w+$/.test(type) && type !== "Request") {
      const contracts = readFileSync(join(packagesDir, pkg, "src", "input-contracts.ts"), "utf8");
      expect(contracts, `${name}: input-contracts.ts exports ${type}`).toMatch(new RegExp(`export (?:interface|type) ${type}\\b`));
    }
  });

  it.each(entries.map((entry) => [entry.name, entry] as const))("%s: the JSDoc keys equal the keys that the runtime checks", async (name, entry) => {
    const { INPUT_KEYS, OPEN_INPUT = [] } = await contractsOf(pkg);
    const contract = documentedInput(defaultFunctionOf(source(entry))?.jsdoc ?? "");
    if (OPEN_INPUT.includes(name)) return expect(contract?.kind).toBe("text");
    const runtime = INPUT_KEYS[name] ?? [];
    const documented = contract?.kind === "keys" ? contract.keys : [];
    expect(contract?.kind).toBe(runtime.length === 0 ? "none" : "keys");
    expect(sorted(documented)).toEqual(sorted(runtime));
  });

  it.each(entries.map((entry) => [entry.name, entry] as const))("%s: a documented childId says it is a UUID from ./children", async (_name, entry) => {
    const jsdoc = plainJsdoc(defaultFunctionOf(source(entry))?.jsdoc ?? "");
    const contract = documentedInput(defaultFunctionOf(source(entry))?.jsdoc ?? "");
    if (contract?.kind !== "keys" || !contract.keys.includes("childId")) return;
    expect(jsdoc).toMatch(/childId[^.]*UUID[^.]*\.\/children[^.]*not a child name/i);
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
