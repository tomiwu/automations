/**
 * The manifest of the pages that an organizer shows between the login and the data. Each fixture is a synthetic
 * page that follows a redacted skeleton of a live page. The contract check reads this manifest and runs every
 * fixture through every entry point of its organizer.
 */
import type { Service } from "@automations/shared";
import type { VariantName } from "./test-fixtures-landing.ts";

/** The request that a reader must send next for the selected profile. */
export interface ExpectedRequest {
  method: "GET" | "POST";
  path: string;
  query: Record<string, string>;
}

/** `succeeds`: the entry point sends the expected request and reads its data. `throws`: it stops at the intermediate page. */
export type VariantExpectation = "succeeds" | "throws";

export interface LandingEntry {
  fixture: string;
  /** The final path of the page after the login. */
  finalPath: string;
  pageType: "picker" | "panel";
  /** The profile or child name that the Account selects. */
  profile: string;
  /** The expected next request, or null when the page is the client panel and needs no selection. */
  next: ExpectedRequest | null;
  variants: Record<VariantName, VariantExpectation>;
}

/** A function that reads the organizer and passes the pages after the login. */
export interface EntryPoint {
  module: string;
  name: string;
}

export interface OrganizerManifest {
  organizer: Service;
  /** The text that the error of an unsupported page must match. */
  errorPattern: RegExp;
  landings: LandingEntry[];
  entryPoints: EntryPoint[];
  /** Why the organizer has no HTML landing page. Set only when `landings` is empty. */
  noLanding?: string;
}

const CHANGE_ROLE = { method: "POST", path: "/role_selector/change_role", query: { school_user_id: "101", user_equivalent_id: "202" } } as const;
const PICKER_PATH = "/role_selector/choose_user_role";
const ALL_SUCCEED: LandingEntry["variants"] = { asIs: "succeeds", asLinks: "succeeds", asForms: "succeeds", unsupported: "succeeds" };
const PICKER_VARIANTS: LandingEntry["variants"] = { ...ALL_SUCCEED, unsupported: "throws" };

const ACTIVENOW: OrganizerManifest = {
  organizer: "activenow",
  errorPattern: /profile (selection|picker)/,
  landings: [
    { fixture: "activenow-role-picker-forms.html", finalPath: PICKER_PATH, pageType: "picker", profile: "Child Two", next: CHANGE_ROLE, variants: PICKER_VARIANTS },
    { fixture: "activenow-role-picker-links.html", finalPath: PICKER_PATH, pageType: "picker", profile: "Child Two", next: CHANGE_ROLE, variants: PICKER_VARIANTS },
    { fixture: "activenow-client-panel.html", finalPath: "/client_panel/upcoming_classes", pageType: "panel", profile: "Child Two", next: null, variants: ALL_SUCCEED },
  ],
  entryPoints: [
    { module: "activenow-source.ts", name: "openActiveNowPanel" },
    { module: "activenow-source.ts", name: "createActiveNowSource" },
    { module: "activenow-ledger.ts", name: "readActiveNowLedger" },
    { module: "ledger-step.ts", name: "runLedgerStep" },
    { module: "activenow-billing-shape.ts", name: "activenowBillingShapeExport" },
  ],
};

const MONDO: OrganizerManifest = {
  organizer: "mondo",
  errorPattern: /Mondo: child .* (not found|not supported)/,
  landings: [
    {
      fixture: "mondo-child-picker.html",
      finalPath: "/parent",
      pageType: "picker",
      profile: "Child Two",
      next: { method: "GET", path: "/auth/set-student/hash-two", query: {} },
      variants: { asIs: "succeeds", asLinks: "throws", asForms: "throws", unsupported: "throws" },
    },
  ],
  entryPoints: [
    { module: "mondo-source.ts", name: "openChild" },
    { module: "mondo-source.ts", name: "createMondoSource" },
    { module: "mondo-ledger.ts", name: "readMondoLedger" },
    { module: "ledger-step.ts", name: "runLedgerStep" },
    { module: "mondo-billing-shape.ts", name: "mondoBillingShapeExport" },
  ],
};

const EDUSKY: OrganizerManifest = {
  organizer: "edusky",
  errorPattern: /Edusky/,
  landings: [],
  entryPoints: [],
  noLanding: "Edusky uses an OAuth API (a password grant that gives an access token) and has no HTML landing page.",
};

export const MANIFEST: readonly OrganizerManifest[] = [ACTIVENOW, MONDO, EDUSKY];
