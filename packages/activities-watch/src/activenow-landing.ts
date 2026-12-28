/**
 * The pages that ActiveNow shows between the login and the data. This module classifies each page and reads the
 * profile picker. It is the only code that makes an `ActiveNowPanel`, so a reader cannot use a page that the
 * classifier did not accept. It sends no request: it gives the request that selects the profile.
 */
import * as cheerio from "cheerio";
import { formBody } from "./http.ts";

export type PageType = "login" | "picker" | "panel" | "unknown";

declare const panelBrand: unique symbol;

/** The page of the client panel of the selected profile. Only `asPanel` makes one. */
export type ActiveNowPanel = string & { readonly [panelBrand]: true };

/** A page and its final URL after the redirects of the HTTP session. */
export interface LandingPage {
  html: string;
  finalUrl: string;
}

/** True when the page is the login form. */
export const loginRejected = (html: string): boolean => html.includes('name="user[password]"');

/** An error about a page between the login and the data. It keeps the page type and the final URL for the diagnostic. */
export class ActiveNowLandingError extends Error {
  constructor(
    message: string,
    readonly pageType: PageType,
    readonly finalUrl: string,
  ) {
    super(message);
    this.name = "ActiveNowLandingError";
  }
}

const CHANGE_ROLE_PATH = "/role_selector/change_role";
const PROFILE_CONTROLS = 'a[href*="change_role"], form[action*="change_role"]';

const pathOf = (finalUrl: string): string => {
  try {
    return new URL(finalUrl).pathname;
  } catch {
    return "";
  }
};

/**
 * Gives the type of a page after the login. The signals, in order: the login form; the final path (a page at
 * `/role_selector/` is a picker, a page at `/client_panel/` is the panel); the `#wrapper` of the panel; profile
 * controls without a wrapper. The empty `#role-selector` element is on both page types, so it is no signal.
 */
export function classifyPage(page: LandingPage): PageType {
  if (loginRejected(page.html)) return "login";
  return typeByPath(pathOf(page.finalUrl)) ?? typeByMarkup(page.html);
}

function typeByPath(path: string): PageType | null {
  if (path.startsWith("/role_selector/")) return "picker";
  return path.startsWith("/client_panel/") ? "panel" : null;
}

function typeByMarkup(html: string): PageType {
  const $ = cheerio.load(html);
  if ($("#wrapper").length > 0) return "panel";
  return $(PROFILE_CONTROLS).length > 0 ? "picker" : "unknown";
}

/** The panel of a page that the classifier accepts as the client panel, or null. */
export function asPanel(page: LandingPage): ActiveNowPanel | null {
  return classifyPage(page) === "panel" ? (page.html as ActiveNowPanel) : null;
}

/** The request that selects one profile. */
export interface ProfileRequest {
  url: string;
  headers: Record<string, string>;
  body: string;
}

type Row = ReturnType<cheerio.CheerioAPI>;

interface Control {
  text: string;
  /** The `action` of a form, or the `href` of a link. */
  target: string;
  /** The form, or null for a link. */
  form: Row | null;
}

const STEP = "ActiveNow profile selection";
const NO_CONTROL = "ActiveNow profile picker: no supported profile control (site changed?)";
const normalized = (text: string): string => text.replace(/\s+/g, " ").trim();

function controlsOf($: cheerio.CheerioAPI): Control[] {
  return $(PROFILE_CONTROLS)
    .toArray()
    .map((node) => {
      const el = $(node);
      const isForm = el.is("form");
      return { text: normalized(el.text()), target: (isForm ? el.attr("action") : el.attr("href")) ?? "", form: isForm ? el : null };
    });
}

function chosenControl(controls: Control[], profile: string | null): Control {
  const matches = controls.filter((control) => profile !== null && control.text.includes(profile));
  if (matches.length === 0) throw new Error(`${STEP}: profile of the Child not found (name changed?)`);
  if (matches.length > 1) throw new Error(`${STEP}: more than one profile matches the name of the Child`);
  return matches[0]!;
}

/** The URL of the control. It must be at the origin of the site, and the path must be the profile change. */
function actionUrl(control: Control, origin: string): URL {
  const url = new URL(control.target, origin);
  if (url.origin !== new URL(origin).origin) throw new Error(`${STEP}: the action is not at the origin of the site`);
  if (url.pathname !== CHANGE_ROLE_PATH) throw new Error(`${STEP}: the action path is not the profile change`);
  return url;
}

function hiddenFields(form: Row): Record<string, string> {
  const fields: Record<string, string> = {};
  form.find('input[type="hidden"][name]').each((_, input) => {
    fields[input.attribs.name ?? ""] = input.attribs.value ?? "";
  });
  return fields;
}

type Fields = { fields: Record<string, string>; token: string };

/** A link has no fields: it uses the token of the page. */
const linkFields = (metaToken: string): Fields => ({ fields: { authenticity_token: metaToken }, token: metaToken });

function formFields(form: Row, metaToken: string): Fields {
  if ((form.attr("method") ?? "").toLowerCase() !== "post") throw new Error(`${STEP}: the form method is not POST`);
  const fields = hiddenFields(form);
  if (!fields.authenticity_token) throw new Error(`${STEP}: the profile form has no CSRF token`);
  return { fields, token: metaToken || fields.authenticity_token };
}

const fieldsOf = (control: Control, metaToken: string): Fields =>
  control.form === null ? linkFields(metaToken) : formFields(control.form, metaToken);

/**
 * The request that selects the profile of the Child on a picker. It throws an error that names the profile
 * selection step when no control matches, when more than one matches, or when the control is not safe to send.
 * It never gives the sign-out form and never chooses a default profile.
 */
export function profileRequest(html: string, origin: string, profile: string | null): ProfileRequest {
  const $ = cheerio.load(html);
  const controls = controlsOf($);
  if (controls.length === 0) throw new Error(NO_CONTROL);
  const control = chosenControl(controls, profile);
  const url = actionUrl(control, origin);
  const metaToken = $("meta[name=csrf-token]").attr("content") ?? "";
  if (control.form === null && !metaToken) throw new Error(`${STEP}: the page has no CSRF token`);
  const { fields, token } = fieldsOf(control, metaToken);
  return {
    url: url.toString(),
    headers: { "content-type": "application/x-www-form-urlencoded", "x-csrf-token": token },
    body: formBody(fields),
  };
}
