/**
 * The landing-page contract. An organizer shows pages between the login and the data: a profile picker or a
 * client panel. A reader must classify each page, select the profile, and never read data from a page that it
 * did not classify. This test runs every synthetic fixture of the manifest, and every variant of it, through
 * every entry point of its organizer. It uses only offline fakes.
 */
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { ActiveNowLedgerOptions } from "./activenow-ledger.ts";
import { WATCHED_SERVICES } from "./targets.ts";
import { MANIFEST, type ExpectedRequest, type LandingEntry, type OrganizerManifest } from "./test-fixtures-landing-manifest.ts";
import { RUNNERS, SITES, fixtureText, sentOf, variantOf, type Outcome, type Sent, type VariantName } from "./test-fixtures-landing.ts";

const SRC = new URL("./", import.meta.url);
const VARIANTS: VariantName[] = ["asIs", "asLinks", "asForms", "unsupported"];
/** These entry points stop after the login and the profile choice. They read no data page. */
const LOGIN_ONLY = new Set(["openActiveNowPanel", "openChild", "mondoBillingShapeExport"]);
const SELECTION = /change_role|set-student/;
const DATA = /^\/client_panel\/(all_events|settlements)|^\/parent\/xhr-/;
const withLandings = MANIFEST.filter((organizer) => organizer.landings.length > 0);

describe("the manifest of landing pages", () => {
  it("has an entry for every organizer in the organizer list of the code", () => {
    expect(MANIFEST.map((organizer) => organizer.organizer).sort()).toEqual([...WATCHED_SERVICES].sort());
  });

  it("says why an organizer has no landing page, and says it only then", () => {
    for (const organizer of MANIFEST) {
      expect(organizer.landings.length === 0, organizer.organizer).toBe(organizer.noLanding !== undefined);
    }
    const edusky = readFileSync(new URL("edusky-source.ts", SRC), "utf8");
    expect(edusky).toMatch(/OAuth/);
    expect(edusky).not.toMatch(/cheerio/);
  });

  it("has an organizer reader for every source file, and no unknown source file", () => {
    const organizers = readdirSync(SRC)
      .map((name) => /^([a-z]+)-source\.ts$/.exec(name)?.[1])
      .filter((name): name is string => name !== undefined);
    expect(organizers.sort()).toEqual([...WATCHED_SERVICES].sort());
  });

  it.each(withLandings)("lists every reader module of $organizer as an entry point", ({ organizer, entryPoints }) => {
    const modules = readdirSync(SRC).filter((name) => new RegExp(`^${organizer}-(source|ledger|billing-shape)\\.ts$`).test(name));
    expect(new Set(entryPoints.map((entry) => entry.module))).toEqual(new Set([...modules, "ledger-step.ts"]));
  });

  it.each(withLandings)("has a runner and an export for every entry point of $organizer", async ({ organizer, entryPoints }) => {
    expect(Object.keys(RUNNERS[organizer] ?? {}).sort()).toEqual(entryPoints.map((entry) => entry.name).sort());
    for (const entry of entryPoints) {
      const loaded = (await import(`./${entry.module}`)) as Record<string, unknown>;
      expect(typeof loaded[entry.name], `${entry.module} ${entry.name}`).toBe("function");
    }
  });

  it("has a manifest entry for every landing fixture file", () => {
    const listed = new Set(MANIFEST.flatMap((organizer) => organizer.landings.map((entry) => entry.fixture)));
    const files = readdirSync(new URL("fixtures/", SRC)).filter((name) => /role-picker|child-picker|client-panel/.test(name));
    expect(files.sort()).toEqual([...listed].sort());
  });

  it("describes each fixture with the page type that the markup has", () => {
    for (const { landings } of MANIFEST) {
      for (const entry of landings) {
        const html = fixtureText(entry.fixture);
        const isPanel = html.includes('id="wrapper"');
        expect(entry.pageType, entry.fixture).toBe(isPanel ? "panel" : "picker");
        expect(entry.finalPath.startsWith("/client_panel/"), entry.fixture).toBe(isPanel);
      }
    }
  });
});

const sameRequest = (sent: Sent, expected: ExpectedRequest): boolean =>
  sent.method === expected.method && sent.path === expected.path && JSON.stringify(sent.query) === JSON.stringify(expected.query);

function expectSelection(sent: Sent[], entry: LandingEntry, label: string): void {
  const selections = sent.filter((request) => SELECTION.test(request.path));
  expect(selections.map((request) => `${request.method} ${request.path}`), label).toEqual(entry.next ? [`${entry.next.method} ${entry.next.path}`] : []);
  if (!entry.next) return;
  expect(sameRequest(selections[0]!, entry.next), `${label}: the request is for the selected profile`).toBe(true);
  if (entry.next.method === "POST") {
    expect(selections[0]!.headers.get("x-csrf-token"), `${label}: CSRF header`).toBeTruthy();
    expect(selections[0]!.body, `${label}: CSRF field`).toMatch(/authenticity_token=[^&]+/);
  }
}

function expectSucceeds(organizer: OrganizerManifest, entry: LandingEntry, name: string, outcome: Outcome, sent: Sent[]): void {
  const label = `${organizer.organizer} ${entry.fixture} ${name}`;
  expect(outcome.error, label).toBeNull();
  expectSelection(sent, entry, label);
  const firstData = sent.findIndex((request) => DATA.test(request.path));
  const selected = sent.findIndex((request) => SELECTION.test(request.path));
  if (LOGIN_ONLY.has(name)) {
    if (entry.pageType === "picker" && name === "openActiveNowPanel") expect(outcome.page, label).toContain('id="wrapper"');
    return;
  }
  expect(firstData, `${label}: data page requested`).toBeGreaterThanOrEqual(0);
  if (entry.next) expect(selected, `${label}: selection before data`).toBeLessThan(firstData);
}

function expectThrows(organizer: OrganizerManifest, entry: LandingEntry, name: string, outcome: Outcome, sent: Sent[]): void {
  const label = `${organizer.organizer} ${entry.fixture} ${name}`;
  expect(outcome.error, `${label}: error`).toMatch(organizer.errorPattern);
  expect(sent.filter((request) => SELECTION.test(request.path)), `${label}: no selection request`).toEqual([]);
  expect(sent.filter((request) => DATA.test(request.path)), `${label}: no data request`).toEqual([]);
}

describe.each(withLandings)("landing contract of $organizer", (organizer) => {
  const cases = organizer.landings.flatMap((entry) => VARIANTS.map((variant) => ({ entry, variant })));
  describe.each(cases)("$entry.fixture as $variant", ({ entry, variant }) => {
    it.each(organizer.entryPoints.map((point) => point.name))("%s", async (name) => {
      const html = variantOf(organizer.organizer, fixtureText(entry.fixture), variant);
      const runtime = SITES[organizer.organizer]!({ path: entry.finalPath, html });
      const outcome = await RUNNERS[organizer.organizer]![name]!({ runtime, profile: entry.profile });
      const sent = sentOf(runtime);
      const expectation = entry.variants[variant];
      if (expectation === "succeeds") expectSucceeds(organizer, entry, name, outcome, sent);
      else expectThrows(organizer, entry, name, outcome, sent);
    });
  });
});

describe("the type of a classified panel", () => {
  it("does not accept an unclassified page in the place of a panel", () => {
    // @ts-expect-error a plain string is not a classified panel: only the shared classifier gives one
    const options: ActiveNowLedgerOptions = { panel: "<html>unclassified</html>" };
    expect(options.panel).toContain("unclassified");
  });

  it("makes a classified panel only in the module of the classifier", () => {
    const makers = readdirSync(SRC)
      .filter((name) => name.endsWith(".ts") && !name.endsWith(".test.ts"))
      .filter((name) => /as ActiveNowPanel\b/.test(readFileSync(new URL(name, SRC), "utf8")));
    expect(makers).toEqual(["activenow-landing.ts"]);
  });
});
