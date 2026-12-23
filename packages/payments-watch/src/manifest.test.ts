import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

// The package code and the code that kody-stage vendors into it (librus-watch, shared).
const roots = [new URL("./", import.meta.url), new URL("../../librus-watch/src/", import.meta.url), new URL("../../shared/src/", import.meta.url)];
const codeLines = (text: string) => text.split("\n").filter((line) => !/^\s*(\*|\/\/|\/\*)/.test(line));
const manifest = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")) as {
  kody: { credentials: Record<string, { description: string }> };
};

function codeFiles(dir: URL): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return entry.name === "fixtures" ? [] : codeFiles(new URL(`${entry.name}/`, dir));
    return /\.ts$/.test(entry.name) && !/\.test\.ts$|test-fixtures\.ts$/.test(entry.name) ? [readFileSync(new URL(entry.name, dir), "utf8")] : [];
  });
}

const placeholders = (text: string) => [...text.matchAll(/\{\{secret:([A-Z0-9_]+)\}\}/g)].map((m) => m[1] ?? "");
const credentialCalls = (text: string) => [...text.matchAll(/\bcredential\(\s*"([A-Z0-9_]+)"\s*\)/g)].map((m) => m[1] ?? "");

describe("Kody manifest", () => {
  const lines = roots.flatMap(codeFiles).flatMap(codeLines);

  it("declares every secret that the package code fills or reads itself", () => {
    const used = new Set(lines.flatMap((text) => [...placeholders(text), ...credentialCalls(text)]));
    expect([...used].sort()).toEqual(["SUPABASE_KEY", "TELEGRAM_BOT_TOKEN"]);
    for (const name of used) expect(manifest.kody.credentials[name]?.description).toBeTruthy();
  });

  it("has no executable {{secret:...}} placeholder other than SUPABASE_KEY (the Kody publish gate refuses TELEGRAM_BOT_TOKEN in a URL path, #320)", () => {
    expect([...new Set(lines.flatMap(placeholders))]).toEqual(["SUPABASE_KEY"]);
    expect(lines.flatMap(credentialCalls)).toContain("TELEGRAM_BOT_TOKEN");
  });
});
