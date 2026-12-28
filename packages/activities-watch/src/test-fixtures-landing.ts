/**
 * Offline support for the landing-page contract check. It has a fake ActiveNow site and a fake Mondo site that
 * answer from the synthetic fixtures, the variants of an intermediate page, and one runner for each entry point
 * that reads an organizer. It sends no request to a live site.
 */
import { readFileSync } from "node:fs";
import * as cheerio from "cheerio";
import { createMemoryStorage } from "@automations/librus-data";
import { fakeRuntime, type Account, type Config, type FakeRuntime } from "@automations/shared";
import { activenowBillingShapeExport } from "./activenow-billing-shape.ts";
import { readActiveNowLedger } from "./activenow-ledger.ts";
import { createActiveNowSource, newActiveNowRun, openActiveNowPanel } from "./activenow-source.ts";
import { createHttp } from "./http.ts";
import { runLedgerStep } from "./ledger-step.ts";
import { mondoBillingShapeExport } from "./mondo-billing-shape.ts";
import { readMondoLedger } from "./mondo-ledger.ts";
import { createMondoSource, openChild } from "./mondo-source.ts";
import { activityTargets, type ActivityTarget } from "./targets.ts";
import { FAMILY_ID, NOW_ACCOUNT, SECRETS, activeNowAccount, card, choirActivity, month, testConfig } from "./test-fixtures.ts";

export const fixtureText = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");

export const ACTIVENOW_ORIGIN = "https://activenow.example.org";
export const MONDO_ORIGIN = "https://mondo.example.org";
const NOW = new Date("2026-10-20T08:00:00Z");
const MONDO_ACCOUNT = "00000000-0000-4000-8000-0000000000a3";
const LOGIN_FORM =
  '<form action="/users/sign_in"><input type="hidden" name="authenticity_token" value="fake_login_token" /><input name="user[email]" /><input type="password" name="user[password]" /></form>';
const LESSONS = month("2026-10", card({ date: "27 października, wtorek" }));
const CLIENT_PANEL_PATH = "/client_panel/upcoming_classes";

/** One request that a reader sent. */
export interface Sent {
  method: string;
  path: string;
  query: Record<string, string>;
  body: string;
  headers: Headers;
}

export const sentOf = (runtime: FakeRuntime): Sent[] =>
  runtime.requests.map(({ input, init }) => {
    const url = new URL(input);
    return {
      method: init?.method ?? "GET",
      path: url.pathname,
      query: Object.fromEntries(url.searchParams),
      body: String(init?.body ?? ""),
      headers: new Headers(init?.headers),
    };
  });

/** The page that the login lands on: its final path and its markup. */
export interface Landing {
  path: string;
  html: string;
}

type Answer = { status?: number; location?: string; body?: string };

function respondWith(routes: (method: string, path: string) => Answer | undefined) {
  return (input: string, init?: RequestInit): Response => {
    const answer = routes(init?.method ?? "GET", new URL(input).pathname) ?? { status: 404, body: "missing" };
    const headers = new Headers();
    if (answer.location) headers.set("location", answer.location);
    return new Response(answer.body ?? "", { status: answer.status ?? 200, headers });
  };
}

const SECRET_VALUES = { ...SECRETS, CHILD1_MONDO_LOGIN: "mondo-one", CHILD1_MONDO_PASSWORD: "mondo pass" };

/** A fake ActiveNow site. The login redirects to the landing page. The profile choice redirects to the client panel. */
export function activeNowSite(landing: Landing): FakeRuntime {
  const panel = landing.path.startsWith("/client_panel/") ? landing.html : fixtureText("activenow-client-panel.html");
  const routes: Record<string, Answer> = {
    "GET /users/sign_in": { body: LOGIN_FORM },
    "POST /users/sign_in": { status: 302, location: landing.path },
    [`GET ${landing.path}`]: { body: landing.html },
    "POST /role_selector/change_role": { status: 302, location: CLIENT_PANEL_PATH },
    [`GET ${CLIENT_PANEL_PATH}`]: { body: panel },
    "GET /client_panel/all_events/events": { body: LESSONS },
    "GET /client_panel/settlements/index": { body: fixtureText("activenow-settlements.html") },
    "GET /client_panel/settlements/table": { body: fixtureText("activenow-settlements-table-future.html") },
  };
  return fakeRuntime({ now: NOW, secrets: SECRET_VALUES, respond: respondWith((method, path) => routes[`${method} ${path}`]) });
}

/** A fake Mondo site. The login redirects to the landing page with the child picker. */
export function mondoSite(landing: Landing): FakeRuntime {
  const routes: Record<string, Answer> = {
    "POST /login": { status: 302, location: landing.path },
    [`GET ${landing.path}`]: { body: landing.html },
    "GET /auth/set-student/hash-one": {},
    "GET /auth/set-student/hash-two": {},
    "GET /parent/xhr-activity/hash-one": { body: fixtureText("mondo-activity.html") },
    "GET /parent/xhr-activity/hash-two": { body: fixtureText("mondo-activity.html") },
    "GET /parent/xhr-saldo/hash-one": { body: "<strong>Twoje saldo -50,00 PLN</strong>" },
    "GET /parent/xhr-saldo/hash-two": { body: "<strong>Twoje saldo -50,00 PLN</strong>" },
  };
  return fakeRuntime({ now: NOW, secrets: SECRET_VALUES, respond: respondWith((method, path) => routes[`${method} ${path}`]) });
}

/** What one run of an entry point did. `error` is null when the entry point gave its data. */
export interface Outcome {
  error: string | null;
  /** The page that `openActiveNowPanel` returned. */
  page?: string;
}

export interface Run {
  runtime: FakeRuntime;
  profile: string;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

async function attempt(work: () => Promise<Outcome>): Promise<Outcome> {
  try {
    return await work();
  } catch (error) {
    return { error: messageOf(error) };
  }
}

const OK: Outcome = { error: null };

function activeNowConfig(profile: string): Config {
  const base = testConfig();
  return { ...base, accounts: [{ ...activeNowAccount, group: profile }], activities: base.activities.filter((a) => a.account_id === NOW_ACCOUNT) };
}

function mondoConfig(profile: string): Config {
  const base = testConfig();
  const account: Account = {
    ...activeNowAccount,
    id: MONDO_ACCOUNT,
    service: "mondo",
    origin: MONDO_ORIGIN,
    group: profile,
    login_secret: "CHILD1_MONDO_LOGIN",
    password_secret: "CHILD1_MONDO_PASSWORD",
  };
  return { ...base, accounts: [account], activities: [{ ...choirActivity, account_id: MONDO_ACCOUNT }] };
}

const targetOf = (config: Config): ActivityTarget => activityTargets(config).targets[0]!;
const ACTIVENOW_LOGIN = { login: "login-one", password: "password one" };
const MONDO_LOGIN = { login: "mondo-one", password: "mondo pass" };

/** The error of a ledger step: the step catches the failure of each Account and logs it. */
async function ledgerStepOutcome(run: Run, config: Config): Promise<Outcome> {
  const storage = createMemoryStorage({ configs: [config], now: () => NOW });
  const summary = await runLedgerStep({ runtime: run.runtime, storage, familyId: FAMILY_ID, targets: activityTargets(config).targets, run: newActiveNowRun() });
  if (summary.failed === 0) return OK;
  const line = run.runtime.logs.find((log) => log.message.startsWith("ledger: read failed: "));
  return { error: line?.message.slice("ledger: read failed: ".length) ?? "ledger: read failed" };
}

async function billingOutcome(account: { status?: string; billingStatus?: number } | undefined): Promise<Outcome> {
  if (account?.status !== undefined) return { error: account.status };
  return account?.billingStatus === 200 ? OK : { error: "billing page not read" };
}

export type Runner = (run: Run) => Promise<Outcome>;

export const RUNNERS: Record<string, Record<string, Runner>> = {
  activenow: {
    openActiveNowPanel: (run) =>
      attempt(async () => ({ error: null, page: await openActiveNowPanel(createHttp(run.runtime), ACTIVENOW_ORIGIN, ACTIVENOW_LOGIN, run.profile) })),
    createActiveNowSource: (run) =>
      attempt(async () => {
        await createActiveNowSource(run.runtime, targetOf(activeNowConfig(run.profile)), "UTC").sessions();
        return OK;
      }),
    readActiveNowLedger: (run) =>
      attempt(async () => {
        await readActiveNowLedger(createHttp(run.runtime), ACTIVENOW_ORIGIN, ACTIVENOW_LOGIN, run.profile);
        return OK;
      }),
    runLedgerStep: (run) => attempt(() => ledgerStepOutcome(run, activeNowConfig(run.profile))),
    activenowBillingShapeExport: (run) =>
      attempt(async () => {
        const storage = createMemoryStorage({ configs: [activeNowConfig(run.profile)], now: () => NOW });
        const result = await activenowBillingShapeExport({ runtime: run.runtime, storage, familyId: FAMILY_ID });
        return billingOutcome(result.accounts[0]);
      }),
  },
  mondo: {
    openChild: (run) =>
      attempt(async () => {
        await openChild(createHttp(run.runtime), MONDO_ORIGIN, MONDO_LOGIN, run.profile);
        return OK;
      }),
    createMondoSource: (run) =>
      attempt(async () => {
        await createMondoSource(run.runtime, targetOf(mondoConfig(run.profile)), "UTC").sessions();
        return OK;
      }),
    readMondoLedger: (run) =>
      attempt(async () => {
        await readMondoLedger(run.runtime, targetOf(mondoConfig(run.profile)));
        return OK;
      }),
    runLedgerStep: (run) => attempt(() => ledgerStepOutcome(run, mondoConfig(run.profile))),
    mondoBillingShapeExport: (run) =>
      attempt(async () => {
        const storage = createMemoryStorage({ configs: [mondoConfig(run.profile)], now: () => NOW });
        const result = await mondoBillingShapeExport({ runtime: run.runtime, storage, familyId: FAMILY_ID });
        const status = result.accounts[0]?.status;
        return status === undefined ? OK : { error: status };
      }),
  },
};

export const SITES: Record<string, (landing: Landing) => FakeRuntime> = { activenow: activeNowSite, mondo: mondoSite };

/** The variants of an intermediate page: the controls as links, as forms, or as an element that no reader supports. */
export type VariantName = "asIs" | "asLinks" | "asForms" | "unsupported";

const TOKEN = "fake_csrf_variant_0000000001";

function profileControls($: cheerio.CheerioAPI) {
  return $('a[href*="change_role"], form[action*="change_role"]');
}

function activeNowVariant(html: string, name: VariantName): string {
  const $ = cheerio.load(html);
  for (const node of profileControls($).toArray()) {
    const el = $(node);
    const inner = el.is("form") ? (el.find("button").html() ?? el.html() ?? "") : (el.html() ?? "");
    const target = el.attr("href") ?? el.attr("action") ?? "";
    if (name === "asForms" && el.is("a")) {
      el.replaceWith(`<form method="post" action="${target}"><button type="submit">${inner}</button><input type="hidden" name="authenticity_token" value="${TOKEN}"></form>`);
    }
    if (name === "asLinks" && el.is("form")) el.replaceWith(`<a href="${target}">${inner}</a>`);
    if (name === "unsupported") el.replaceWith(`<div class="profile" data-target="${target}">${inner}</div>`);
  }
  if (name === "asLinks" && $("meta[name=csrf-token]").length === 0) $("head").append(`<meta name="csrf-token" content="${TOKEN}">`);
  return $.html();
}

function mondoVariant(html: string, name: VariantName): string {
  const $ = cheerio.load(html);
  for (const node of $("button").toArray()) {
    const el = $(node);
    const hash = /photo-children\/([\w-]+)/.exec(el.find("img").attr("src") ?? "")?.[1] ?? "";
    const inner = el.html() ?? "";
    if (name === "asForms") el.replaceWith(`<form method="post" action="/auth/set-student/${hash}"><button type="submit">${inner}</button></form>`);
    if (name === "asLinks") el.replaceWith(`<a href="/auth/set-student/${hash}">${inner}</a>`);
    if (name === "unsupported") el.replaceWith(`<div data-hash="${hash}">${inner}</div>`);
  }
  return $.html();
}

export function variantOf(organizer: string, html: string, name: VariantName): string {
  if (name === "asIs") return html;
  return organizer === "mondo" ? mondoVariant(html, name) : activeNowVariant(html, name);
}
