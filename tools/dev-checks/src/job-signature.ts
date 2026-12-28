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

/** One line for each entry: line `i` assigns the default export of `entries[i]` to the Kody job signature. */
function probeSource(entries: readonly JobEntry[]): string {
  return entries
    .map((entry, index) => `import job${index} from ${JSON.stringify(entry.file)}; const check${index}: ${KODY_JOB_SIGNATURE} = job${index};`)
    .join("\n");
}

function programOf(root: string, probe: string, source: string): ts.Program {
  const config = ts.readConfigFile(join(root, "tsconfig.base.json"), ts.sys.readFile).config;
  const options = ts.parseJsonConfigFileContent(config, ts.sys, root).options;
  const host = ts.createCompilerHost(options);
  const getSourceFile = host.getSourceFile.bind(host);
  host.getSourceFile = (name, ...rest) => (name === probe ? ts.createSourceFile(name, source, rest[0]) : getSourceFile(name, ...rest));
  return ts.createProgram([probe], options, host);
}

/** Returns one message per job entry whose default export is not assignable to the Kody job signature. */
export function checkJobSignatures(root: string, entries: readonly JobEntry[]): string[] {
  const probe = join(root, "tools", "dev-checks", "src", "job-signature.probe.ts");
  const program = programOf(root, probe, probeSource(entries));
  const file = program.getSourceFile(probe)!;
  return program.getSemanticDiagnostics(file).map((diagnostic) => {
    const entry = entries[file.getLineAndCharacterOfPosition(diagnostic.start ?? 0).line]!;
    return `${entry.pkg} ${entry.job}: ${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
  });
}
