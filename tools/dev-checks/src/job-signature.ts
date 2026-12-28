import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";

// Kody calls a job as `(params?: Record<string, unknown>) => unknown`. TypeScript checks the parameter of a
// function in the opposite direction, so a job parameter such as `Record<string, never>` is not assignable (#335).
// This module loads each job entry named in `kody.jobs` and checks the default export against that signature.

export const KODY_JOB_SIGNATURE = "(params?: Record<string, unknown> | undefined) => unknown";

export interface JobEntry {
  pkg: string;
  job: string;
  file: string;
}

interface Manifest {
  kody?: { jobs?: Record<string, { entry: string }> };
}

function jobsOfPackage(packagesDir: string, pkg: string): JobEntry[] {
  const manifestFile = join(packagesDir, pkg, "package.json");
  if (!existsSync(manifestFile)) return [];
  const manifest = JSON.parse(readFileSync(manifestFile, "utf8")) as Manifest;
  return Object.entries(manifest.kody?.jobs ?? {}).map(([job, { entry }]) => ({
    pkg,
    job,
    file: resolve(packagesDir, pkg, entry),
  }));
}

/** Reads `kody.jobs` from the `package.json` of every package in `packagesDir`. */
export function jobEntriesOf(packagesDir: string): JobEntry[] {
  return readdirSync(packagesDir).sort().flatMap((pkg) => jobsOfPackage(packagesDir, pkg));
}

/** The TypeScript source that assigns the default export of each job entry to the Kody job signature. */
export function probeSource(entries: readonly JobEntry[]): string {
  return entries
    .map((entry, index) => {
      const path = JSON.stringify(entry.file);
      return `import job${index} from ${path};\nconst check${index}: ${KODY_JOB_SIGNATURE} = job${index};\nexport { check${index} };`;
    })
    .join("\n");
}

function compilerOptions(root: string): ts.CompilerOptions {
  const read = ts.readConfigFile(join(root, "tsconfig.base.json"), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, root);
  return { ...parsed.options, noEmit: true, typeRoots: [join(root, "node_modules", "@types")] };
}

function programOf(root: string, source: string, probe: string): ts.Program {
  const options = compilerOptions(root);
  const host = ts.createCompilerHost(options);
  const original = host.getSourceFile.bind(host);
  host.getSourceFile = (name, languageVersion, ...rest) =>
    name === probe ? ts.createSourceFile(name, source, languageVersion) : original(name, languageVersion, ...rest);
  const fileExists = host.fileExists.bind(host);
  host.fileExists = (name) => name === probe || fileExists(name);
  return ts.createProgram([probe], options, host);
}

function labelOf(entries: readonly JobEntry[], diagnostic: ts.Diagnostic, source: string): string {
  const line = source.slice(0, diagnostic.start ?? 0).split("\n").length - 1;
  const entry = entries[Math.floor(line / 3)];
  return entry ? `${entry.pkg} ${entry.job}` : "job entry";
}

/** Returns one message per job entry whose default export is not assignable to the Kody job signature. */
export function checkJobSignatures(root: string, entries: readonly JobEntry[]): string[] {
  const probe = join(root, "tools", "dev-checks", "src", "job-signature.probe.ts");
  const source = probeSource(entries);
  const program = programOf(root, source, probe);
  const diagnostics = program.getSemanticDiagnostics(program.getSourceFile(probe));
  return diagnostics.map((diagnostic) => {
    const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n");
    return `${labelOf(entries, diagnostic, source)}: ${message}`;
  });
}
