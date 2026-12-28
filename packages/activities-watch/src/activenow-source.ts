/**
 * The only code that knows how ActiveNow is read: a Rails login form with a CSRF token, a profile
 * picker, then the page of all lessons of the chosen profile. The secret values come from
 * `Runtime.secret`. They go only into the login form.
 */
import * as cheerio from "cheerio";
import { localDate, type Account, type Runtime } from "@automations/shared";
import { parseActiveNowEvents } from "./activenow-parse.ts";
import { ACTIVENOW_CACHE_TTL_MS, goodEntry, isFresh, keptEntry, loadEntry, nextFetchAt, saveEntry, type CacheEntry, type CacheStore } from "./activenow-cache.ts";
import { toSession } from "./activenow-sessions.ts";
import { ActiveNowLandingError, asPanel, classifyPage, loginRejected, profileRequest, type ActiveNowPanel, type LandingPage, type ProfileRequest } from "./activenow-landing.ts";
import { createHttp, formBody, type Http, type HttpResult, type RequestOptions } from "./http.ts";
import { inWindow, type Session } from "./sessions.ts";
import { firstActivity, type ActivityTarget, type SessionSource, type SourceReading } from "./targets.ts";

export interface Login {
  login: string;
  password: string;
}

/** The login and password of an Account, read from its secret names. */
export async function loginOf(runtime: Runtime, account: Account): Promise<Login> {
  return { login: await runtime.secret(account.login_secret), password: await runtime.secret(account.password_secret) };
}

export { loginRejected };

const LOGIN_REJECTED = "ActiveNow: login rejected (check credentials)";

/** ActiveNow answered with the login form instead of a page of the panel. */
export class ActiveNowLoginRedirectError extends Error {
  constructor(message: string = LOGIN_REJECTED) {
    super(message);
    this.name = "ActiveNowLoginRedirectError";
  }
}

/** One authenticated ActiveNow session: the cookie jar and the client panel of the selected profile. */
export interface ActiveNowSession {
  http: Http;
  panel: ActiveNowPanel;
}

/**
 * State that the ActiveNow Sessions step shares with the later steps of one run. A live login of the Sessions
 * puts its session here, so the ledger step reuses it and does not log in again. `blocked` is true when the
 * Sessions step got a block page: no later step sends a request.
 */
export interface ActiveNowRun {
  sessions: Map<string, ActiveNowSession>;
  blocked: boolean;
}

export const newActiveNowRun = (): ActiveNowRun => ({ sessions: new Map(), blocked: false });

export const blockPage = (text: string): boolean => /Dostęp zablokowany|tymczasowo zablokowany/.test(text);

export const ACTIVE_NOW_BLOCK =
  "ActiveNow: HTTP 403, access temporarily blocked by ActiveNow (from the Kody network; clears within about 1 hour)";

export function isActiveNowBlock(error: unknown): boolean {
  return error instanceof Error && error.message === ACTIVE_NOW_BLOCK;
}

/**
 * Sends one request and checks its status. A 403 block page means ActiveNow blocks the network for about an
 * hour. The error ends the read of the Account, so no request is repeated: a retry makes the block longer.
 */
export async function checked(http: Http, url: string, init?: RequestOptions): Promise<HttpResult> {
  const result = await http.request(url, init);
  if (result.status >= 200 && result.status < 400) return result;
  if (result.status === 403 && blockPage(result.text)) throw new Error(ACTIVE_NOW_BLOCK);
  throw new Error(`ActiveNow: HTTP ${result.status} from ${new URL(url).pathname}`);
}

async function login(http: Http, origin: string, secrets: Login): Promise<LandingPage> {
  const form = await checked(http, `${origin}/users/sign_in`);
  const token = cheerio.load(form.text)("input[name=authenticity_token]").attr("value");
  if (!token) throw new Error("ActiveNow: login form not found (site changed?)");
  const after = await checked(http, `${origin}/users/sign_in`, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", referer: `${origin}/users/sign_in` },
    body: formBody({ authenticity_token: token, "user[email]": secrets.login, "user[password]": secrets.password }),
  });
  if (loginRejected(after.text)) throw new ActiveNowLoginRedirectError();
  return { html: after.text, finalUrl: after.finalUrl };
}

export const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The client panel of the selected profile, and the final URL of the page. */
export interface ActiveNowLanding {
  panel: ActiveNowPanel;
  finalUrl: string;
}

const AFTER_LOGIN_UNKNOWN = "ActiveNow: the page after login is not a known page (site changed?)";
const AFTER_CHOICE_PICKER = "ActiveNow profile selection: the profile picker came back after the profile choice";
const AFTER_CHOICE_UNKNOWN = "ActiveNow profile selection: the page after the profile choice is not the client panel (site changed?)";

/**
 * The client panel of a page that the classifier accepts. A login form, a picker or an unknown page is an error.
 * Only a page after the profile choice can be a picker here.
 */
function landingOf(page: LandingPage, unknown: string): ActiveNowLanding {
  const panel = asPanel(page);
  if (panel) return { panel, finalUrl: page.finalUrl };
  const type = classifyPage(page);
  if (type === "login") throw new ActiveNowLoginRedirectError();
  throw new ActiveNowLandingError(type === "picker" ? AFTER_CHOICE_PICKER : unknown, type, page.finalUrl);
}

/** The request of the picker that selects the profile. An error keeps the page type and the final URL of the picker. */
function pickerRequest(page: LandingPage, origin: string, profile: string | null): ProfileRequest {
  try {
    return profileRequest(page.html, origin, profile);
  } catch (error) {
    throw new ActiveNowLandingError(messageOf(error), "picker", page.finalUrl);
  }
}

/** Sends the request that selects the profile. The answer must be the client panel. */
async function submitProfile(http: Http, origin: string, page: LandingPage, profile: string | null): Promise<ActiveNowLanding> {
  const request = pickerRequest(page, origin, profile);
  const answer = await checked(http, request.url, { method: "POST", headers: request.headers, body: request.body });
  return landingOf({ html: answer.text, finalUrl: answer.finalUrl }, AFTER_CHOICE_UNKNOWN);
}

/**
 * Opens the profile of the Child when the login shows a picker. A login with one Child goes straight to the client
 * panel, also when its menu has profile links. Every page is classified before the code uses it.
 */
async function chooseProfile(http: Http, origin: string, page: LandingPage, profile: string | null): Promise<ActiveNowLanding> {
  if (classifyPage(page) === "picker") return submitProfile(http, origin, page, profile);
  return landingOf(page, AFTER_LOGIN_UNKNOWN);
}

/** Logs in and opens the client panel of the profile, with the final URL of the page. */
export async function openActiveNowLanding(http: Http, origin: string, secrets: Login, profile: string | null): Promise<ActiveNowLanding> {
  return chooseProfile(http, origin, await login(http, origin, secrets), profile);
}

/** Logs in and opens the client panel of the profile. It is the page after the profile choice, or after login when there is one Child. */
export async function openActiveNowPanel(http: Http, origin: string, secrets: Login, profile: string | null): Promise<ActiveNowPanel> {
  return (await openActiveNowLanding(http, origin, secrets, profile)).panel;
}

async function allLessons(http: Http, target: ActivityTarget, secrets: Login, run?: ActiveNowRun): Promise<string> {
  const { origin, group } = target.account;
  const { panel } = await openActiveNowLanding(http, origin, secrets, group);
  run?.sessions.set(target.account.id, { http, panel });
  const page = await checked(http, `${origin}/client_panel/all_events/events?around_now=true`, {
    headers: { "x-requested-with": "XMLHttpRequest" },
  });
  if (loginRejected(page.text)) throw new Error("ActiveNow: lessons page not available (login lost)");
  return page.text;
}

export interface ActiveNowOptions {
  /** Keeps the Sessions between runs. Without it every read fetches from ActiveNow. */
  store?: CacheStore;
  /** Time between two fetches of one Account. */
  ttlMs?: number;
  /** Shares the live login and a block page of this source with the later steps of the run. */
  run?: ActiveNowRun;
}

async function fetchSessions(runtime: Runtime, target: ActivityTarget, timezone: string, run?: ActiveNowRun): Promise<Session[]> {
  const activity = firstActivity(target);
  const html = await allLessons(createHttp(runtime), target, await loginOf(runtime, target.account), run);
  return windowed(parseActiveNowEvents(html).map((event) => toSession(event, target.child, activity)), runtime, timezone);
}

function windowed(sessions: Session[], runtime: Runtime, timezone: string): Session[] {
  const today = localDate(runtime.now(), timezone);
  return sessions.filter((session) => inWindow(session, today)).sort((a, b) => a.start.localeCompare(b.start));
}

/** Gives the cached Sessions that still are in the window, with the error of the last attempt. */
function fromCache(runtime: Runtime, timezone: string, entry: CacheEntry | undefined, error?: string): SourceReading {
  const reading: SourceReading = {
    sessions: windowed(entry?.sessions ?? [], runtime, timezone),
    cached: entry !== undefined && entry.fetchedAt !== null,
    fetchedAt: entry?.fetchedAt ?? null,
  };
  return error === undefined ? reading : { ...reading, error };
}

async function attempt(
  runtime: Runtime,
  target: ActivityTarget,
  timezone: string,
  previous: CacheEntry | undefined,
  run?: ActiveNowRun,
): Promise<{ entry: CacheEntry; reading: SourceReading }> {
  const now = runtime.now();
  try {
    const sessions = await fetchSessions(runtime, target, timezone, run);
    if (sessions.length === 0) {
      const entry = keptEntry(previous, now, null);
      return { entry, reading: fromCache(runtime, timezone, entry) };
    }
    const entry = goodEntry(now, sessions);
    return { entry, reading: { sessions, cached: false, fetchedAt: entry.fetchedAt } };
  } catch (error) {
    if (run && isActiveNowBlock(error)) run.blocked = true;
    const message = messageOf(error);
    const entry = keptEntry(previous, now, message);
    return { entry, reading: fromCache(runtime, timezone, entry, message) };
  }
}

function logLine(runtime: Runtime, entry: CacheEntry, ttlMs: number, fetched: boolean): void {
  const next = nextFetchAt(entry, ttlMs).toISOString();
  if (!fetched) runtime.log("info", `activenow: cached (next fetch after ${next})`);
  else runtime.log("info", entry.error === null ? "activenow: fetched" : `activenow: fetch failed (next fetch after ${next})`);
}

/**
 * Reads the Sessions of one ActiveNow Account for the next 14 days. The `group` of the Account is the
 * name of the profile of the Child when one login serves several Children. With a store, ActiveNow is
 * fetched at most once in the TTL for the Account, counted from the last attempt. A failed or empty fetch
 * keeps the last good Sessions.
 */
export function createActiveNowSource(
  runtime: Runtime,
  target: ActivityTarget,
  timezone: string,
  options: ActiveNowOptions = {},
): SessionSource {
  const ttlMs = options.ttlMs ?? ACTIVENOW_CACHE_TTL_MS;
  const { store } = options;
  async function read(): Promise<SourceReading> {
    if (!store) return (await attempt(runtime, target, timezone, undefined, options.run)).reading;
    const previous = await loadEntry(store, target.account.id);
    if (previous && isFresh(previous, runtime.now(), ttlMs)) {
      logLine(runtime, previous, ttlMs, false);
      return fromCache(runtime, timezone, previous, previous.error ?? undefined);
    }
    const { entry, reading } = await attempt(runtime, target, timezone, previous, options.run);
    await saveEntry(store, target.account.id, entry);
    logLine(runtime, entry, ttlMs, true);
    return reading;
  }
  return {
    read,
    async sessions(): Promise<Session[]> {
      const reading = await read();
      if (reading.error !== undefined) throw new Error(reading.error);
      return reading.sessions;
    },
  };
}
