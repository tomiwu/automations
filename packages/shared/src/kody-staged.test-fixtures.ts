import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const repoRoot = new URL("../../../", import.meta.url).pathname;
const stageTool = join(repoRoot, "tools", "kody-stage", "stage.mjs");

export interface CredentialNeed {
  provider?: unknown;
  kind?: unknown;
  supplier?: unknown;
  description?: unknown;
}

export interface StagedPackage {
  dir: string;
  manifest: { kody: { credentials?: Record<string, CredentialNeed>; jobs?: Record<string, { schedule?: { type: string; expression: string } }> } };
  /** The code lines of every staged source file (`src/` and `vendor/`), without comment lines and `.d.ts` files. */
  lines: string[];
}

const isCommentLine = (line: string): boolean => /^\s*(\*|\/\/|\/\*)/.test(line);

function sourcePaths(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return name === "node_modules" ? [] : sourcePaths(path);
    return /\.(ts|mts|js|mjs)$/.test(name) && !name.endsWith(".d.ts") ? [path] : [];
  });
}

/** Stages one workspace package with `tools/kody-stage/stage.mjs` into a new temporary directory and reads the tree. */
export function stageKodyPackage(name: string): StagedPackage {
  const dir = mkdtempSync(join(tmpdir(), `kody-stage-${name}-`));
  execFileSync("node", [stageTool, join(repoRoot, "packages", name), dir], { stdio: "pipe" });
  const lines = ["src", "vendor"].flatMap((part) => {
    try {
      return sourcePaths(join(dir, part));
    } catch {
      return [];
    }
  }).flatMap((path) => readFileSync(path, "utf8").split("\n").filter((line) => !isCommentLine(line)));
  return { dir, manifest: JSON.parse(readFileSync(join(dir, "package.json"), "utf8")), lines };
}

export function removeStaged(staged: StagedPackage): void {
  rmSync(staged.dir, { recursive: true, force: true });
}

const CALL = /\bcredential(?:s|\.visitor)?\(/g;
const LITERAL_CALL = /\bcredential(?:s|\.visitor)?\(\s*(["'])([^"']+)\1\s*[,)]/g;

/** Executable `{{secret:...}}` placeholders in the code lines. */
export const executablePlaceholders = (lines: string[]): string[] => lines.flatMap((line) => line.match(/\{\{secret:[^}]*\}\}/g) ?? []);

/** The calls of `credential(...)`, `credentials(...)` and `credential.visitor(...)`, split by literal and not literal key. */
export function credentialCalls(lines: string[]): { literal: string[]; total: number } {
  const text = lines.join("\n");
  return { literal: [...text.matchAll(LITERAL_CALL)].map((match) => match[2] ?? ""), total: [...text.matchAll(CALL)].length };
}

const SLUG = /^[a-z0-9-]+$/;

/** The problems of one declared credential need (Kody binds it only with a lowercase provider, a kind and a publisher). */
export function needProblems(name: string, need: CredentialNeed | undefined): string[] {
  const problems: string[] = [];
  if (!need) return [`${name}: not declared`];
  if (typeof need.provider !== "string" || !SLUG.test(need.provider)) problems.push(`${name}: provider must match ${SLUG}`);
  if (need.kind !== "secret" && need.kind !== "url") problems.push(`${name}: kind must be "secret" or "url"`);
  if (need.supplier !== "publisher") problems.push(`${name}: supplier must be "publisher"`);
  if (typeof need.description !== "string" || need.description.trim() === "") problems.push(`${name}: description is empty`);
  return problems;
}

/** All problems of the staged package: placeholders, calls without a literal key, undeclared and unused needs. */
export function stagedCredentialProblems(staged: StagedPackage): string[] {
  const declared = staged.manifest.kody.credentials ?? {};
  const calls = credentialCalls(staged.lines);
  const used = new Set(calls.literal);
  return [
    ...executablePlaceholders(staged.lines).map((placeholder) => `executable placeholder ${placeholder}`),
    ...(calls.total === calls.literal.length ? [] : [`${calls.total - calls.literal.length} credential call(s) without a literal key`]),
    ...[...used].flatMap((name) => needProblems(name, declared[name])),
    ...Object.keys(declared).filter((name) => !used.has(name)).map((name) => `${name}: declared but not used`),
  ];
}
