import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { main, runDemo, type DemoFixture } from "./ledger-pause-demo.ts";

const PATH = new URL("./fixtures/ledger-pause-diagnostics.json", import.meta.url);
const fixture = JSON.parse(readFileSync(PATH, "utf8")) as DemoFixture;

describe("the ledger pause demo", () => {
  it("shows the request counts, the pause, could_not_check, the resume events and the diagnostics", async () => {
    const text = (await runDemo(fixture)).join("\n");
    expect(text).toContain("requests: activenow=0 edusky=0 mondo=0 mondoTwo=2");
    expect(text).toContain("paused since");
    expect(text).toContain("payment view activenow Child One: could_not_check (paused)");
    expect(text).toContain("(new deployment)");
    expect(text).toContain("(7 days)");
    expect(text).toContain("Edusky agreements: not available (HTTP 403) | agreements: status=403");
    expect(text).toContain("amount colour not recognised");
    expect(text).toContain("Mondo: saldo not found");
    expect(text).toContain("personal-data markers checked: 7, found in the output: 0");
  });

  it("never shows a paused account as nothing to pay", async () => {
    const lines = await runDemo(fixture);
    const pausedLines = lines.filter((line) => line.includes("state ") && line.includes("paused since"));
    expect(pausedLines.length).toBeGreaterThan(0);
    const views = lines.filter((line) => line.startsWith("  payment view") && line.includes("(paused)"));
    expect(views.every((line) => line.includes("could_not_check"))).toBe(true);
  });

  it("has no personal-data marker in the output", async () => {
    const text = (await runDemo(fixture)).join("\n");
    for (const marker of fixture.markers) expect(text).not.toContain(marker);
  });

  it("fails when a marker is in the output", async () => {
    await expect(runDemo({ ...fixture, markers: [...fixture.markers, "Edusky agreements"] })).rejects.toThrow("personal-data markers in the demo output: 1");
  });

  it("needs a fixture path", async () => {
    await expect(main([])).rejects.toThrow("Usage");
  });
});
