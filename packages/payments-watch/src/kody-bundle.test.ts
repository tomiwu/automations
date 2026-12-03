import { execFileSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { builtinModules } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build, type BuildOptions, type Plugin } from "esbuild";
import { afterAll, describe, expect, it } from "vitest";

const root = resolve(import.meta.dirname, "..");
const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as {
  exports: Record<string, string>;
  kody: { jobs: Record<string, { entry: string }>; app?: { entry: string } };
};

const entries = [
  ...new Set([
    ...Object.values(pkg.exports),
    ...Object.values(pkg.kody.jobs).map((job) => job.entry),
    ...(pkg.kody.app ? [pkg.kody.app.entry] : []),
  ]),
];

const stubKody: Plugin = {
  name: "stub-kody",
  setup(b) {
    b.onResolve({ filter: /^kody:/ }, (args) => ({ path: args.path, namespace: "kody-stub" }));
    b.onLoad({ filter: /.*/, namespace: "kody-stub" }, () => ({ contents: "module.exports = new Proxy({}, { get: () => () => undefined });", loader: "js" }));
  },
};

const outDir = mkdtempSync(join(tmpdir(), "pw-bundle-"));
afterAll(() => rmSync(outDir, { recursive: true, force: true }));

const builtins = new Set(builtinModules.flatMap((name) => [name, `node:${name}`]));

// The options of the Kody bundler.
const kodyOptions: BuildOptions = {
  bundle: true,
  format: "esm",
  platform: "neutral",
  conditions: ["workerd", "worker", "browser"],
  mainFields: ["module", "main"],
  external: [...builtins],
  plugins: [stubKody],
  logLevel: "silent",
};

async function bundle(options: BuildOptions, name: string): Promise<{ file: string; builtinRequires: string[] }> {
  const outfile = join(outDir, `${name.replace(/[^a-z0-9]+/gi, "_")}.mjs`);
  await build({ ...kodyOptions, ...options, outfile });
  const text = readFileSync(outfile, "utf8");
  const required = [...text.matchAll(/__require\("([^"]+)"\)/g)].map((m) => m[1] as string);
  return { file: outfile, builtinRequires: [...new Set(required.filter((n) => builtins.has(n)))] };
}

const SPECIFIER = /(?:^|\n)\s*(?:import|export)\s+(?!type\b)[^;"']*?from\s*["']([^"']+)["']|(?:^|\n)\s*import\s*["']([^"']+)["']|\bimport\(\s*["']([^"']+)["']\s*\)/g;

function packageName(specifier: string): string {
  return specifier.startsWith("@") ? specifier.split("/").slice(0, 2).join("/") : (specifier.split("/")[0] as string);
}

/** Bare npm package names that the files of the Kody staged tree import (vendored workspace packages included). */
function npmPackagesOf(stagedDir: string): string[] {
  const names = new Set<string>();
  for (const file of readdirSync(stagedDir, { recursive: true, encoding: "utf8" }).filter((f) => f.endsWith(".ts"))) {
    for (const m of readFileSync(join(stagedDir, file), "utf8").matchAll(SPECIFIER)) {
      const specifier = (m[1] ?? m[2] ?? m[3]) as string;
      if (/^(\.|node:|kody:)/.test(specifier)) continue;
      names.add(packageName(specifier));
    }
  }
  return [...names].sort();
}

function bundlePackageRoot(name: string) {
  return bundle({ stdin: { contents: `export * from ${JSON.stringify(name)};`, resolveDir: root, loader: "js" } }, `root-${name}`);
}

const stagedDir = join(outDir, "staged");
execFileSync(process.execPath, [join(root, "..", "..", "tools", "kody-stage", "stage.mjs"), root, stagedDir], { stdio: "pipe" });
const npmPackages = npmPackagesOf(stagedDir).filter((name) => !builtins.has(name));

describe("Kody ESM bundle", () => {
  it.each(entries)("%s has no CommonJS require of a Node built-in and loads in ESM", async (entry) => {
    const { file, builtinRequires } = await bundle({ entryPoints: [join(root, entry)] }, entry);
    expect(builtinRequires).toEqual([]);
    await expect(import(pathToFileURL(file).href)).resolves.toBeDefined();
  });

  // Kody loads the package root, also for a deep subpath import.
  it.each(npmPackages)("the package root of %s has no CommonJS require of a Node built-in", async (name) => {
    const { builtinRequires } = await bundlePackageRoot(name);
    expect(builtinRequires, `${name} requires Node built-ins: ${builtinRequires.join(", ")}`).toEqual([]);
  });

  it("finds the npm packages of the staged runtime sources", () => {
    expect(npmPackages).toEqual(expect.arrayContaining(["cheerio", "uqr"]));
  });

  it("finds the Node built-ins that a CommonJS package root requires", async () => {
    const { builtinRequires } = await bundlePackageRoot("pngjs");
    expect(builtinRequires).toEqual(expect.arrayContaining(["zlib", "stream"]));
  });
});
