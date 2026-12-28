import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";

const repoRoot = new URL("../../../", import.meta.url).pathname;

/** The Kody credential needs of the `kody.credentials` field of a package manifest. */
export interface CredentialNeed {
  provider?: unknown;
  kind?: unknown;
  supplier?: unknown;
  description?: unknown;
}

const CALL = /(?<![\w.$])(credentials?(?:\.visitor)?)\((?=\s*(.{0,80}))/g;
const LITERAL_KEY = /^(["'])([^"'`\\]+)\1\s*[,)]/;
const PLACEHOLDER = /\{\{secret:([A-Za-z0-9_]+)\}\}/g;
const PROVIDER = /^[a-z0-9-]+$/;

/** Stages one workspace package with `tools/kody-stage/stage.mjs` into a new temporary directory. */
export function stagePackage(name: string): string {
  const out = join(mkdtempSync(join(tmpdir(), "kody-stage-")), name);
  execFileSync("node", [join(repoRoot, "tools/kody-stage/stage.mjs"), join(repoRoot, "packages", name), out], { stdio: "pipe" });
  return out;
}

function tsFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return tsFiles(path);
    return /\.ts$/.test(entry) && !/\.d\.ts$/.test(entry) ? [path] : [];
  });
}

const isComment = (line: string) => /^\s*(\*|\/\/|\/\*)/.test(line);

function codeOf(path: string): string {
  return readFileSync(path, "utf8").split("\n").filter((line) => !isComment(line)).join("\n");
}

/** What the code of a staged tree (`src/` and `vendor/`) does with Kody credentials. */
export interface StagedUse {
  placeholders: string[];
  keys: string[];
  nonLiteral: string[];
}

/** Reads every staged source file. Comments and declaration files do not count. */
export function stagedUse(dir: string): StagedUse {
  const use: StagedUse = { placeholders: [], keys: [], nonLiteral: [] };
  for (const root of ["src", "vendor"]) {
    for (const path of tsFiles(join(dir, root))) {
      const code = codeOf(path);
      for (const match of code.matchAll(PLACEHOLDER)) use.placeholders.push(`${relative(dir, path)}: ${match[1]}`);
      for (const match of code.matchAll(CALL)) {
        const literal = LITERAL_KEY.exec(match[2] ?? "");
        if (literal) use.keys.push(literal[2] ?? "");
        else use.nonLiteral.push(`${relative(dir, path)}: ${match[1]}(${(match[2] ?? "").slice(0, 30)}`);
      }
    }
  }
  use.keys = [...new Set(use.keys)].sort();
  return use;
}

function needProblems(key: string, need: CredentialNeed): string[] {
  const problems: string[] = [];
  if (typeof need.provider !== "string" || !PROVIDER.test(need.provider)) problems.push(`${key}: provider must match ^[a-z0-9-]+$`);
  if (need.kind !== "secret" && need.kind !== "url") problems.push(`${key}: kind must be "secret" or "url"`);
  if (need.supplier !== "publisher") problems.push(`${key}: supplier must be "publisher"`);
  if (typeof need.description !== "string" || need.description.trim() === "") problems.push(`${key}: description is empty`);
  return problems;
}

/** The credential problems of a staged package tree. An empty list means the tree is clean. */
export function stagedCredentialProblems(dir: string): string[] {
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as { kody?: { credentials?: Record<string, CredentialNeed> } };
  const declared = manifest.kody?.credentials ?? {};
  const use = stagedUse(dir);
  return [
    ...use.placeholders.map((place) => `executable placeholder ${place}`),
    ...use.nonLiteral.map((call) => `credential call without a literal key ${call}`),
    ...use.keys.filter((key) => !(key in declared)).map((key) => `${key} is called but not declared in kody.credentials`),
    ...Object.keys(declared).filter((key) => !use.keys.includes(key)).map((key) => `${key} is declared but the staged package does not use it`),
    ...Object.entries(declared).flatMap(([key, need]) => needProblems(key, need)),
  ];
}
