import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const SRC = new URL("./", import.meta.url);

function sources(dir: URL): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((item) => {
    if (item.isDirectory()) return item.name === "fixtures" || item.name === "test-fixtures" ? [] : sources(new URL(`${item.name}/`, dir));
    return item.name.endsWith(".ts") && !item.name.endsWith(".test.ts") ? [new URL(item.name, dir).pathname] : [];
  });
}

describe("payments-watch reads saved ledgers only", () => {
  const files = sources(SRC);

  it("has source files to check", () => {
    expect(files.length).toBeGreaterThan(10);
  });

  it("never imports an organizer login or reads an Account login secret", () => {
    const forbidden = [/openActiveNowPanel/, /createHttp/, /@tomiwu\/activities-watch/, /login_secret/, /password_secret/, /activenow-ledger/];
    for (const file of files) {
      const text = readFileSync(file, "utf8");
      for (const pattern of forbidden) expect(text, `${file} matches ${pattern}`).not.toMatch(pattern);
    }
  });
});
