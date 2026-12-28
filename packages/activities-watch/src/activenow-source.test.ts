import { readFileSync } from "node:fs";
import { fakeRuntime } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { ActiveNowLandingError } from "./activenow-landing.ts";
import { ActiveNowLoginRedirectError, createActiveNowSource, openActiveNowPanel } from "./activenow-source.ts";
import { createHttp } from "./http.ts";
import { activityTargets } from "./targets.ts";
import { SECRETS, card, month, testConfig } from "./test-fixtures.ts";

const LOGIN_FORM =
  '<form action="/users/sign_in"><input type="hidden" name="authenticity_token" value="tok+/=" /><input name="user[email]" /><input type="password" name="user[password]" /></form>';
const PICKER =
  '<meta name="csrf-token" content="csrf1"><a href="/role_selector/change_role?school_user_id=1&amp;user_equivalent_id=2"><p>Child Zero</p></a><a href="/role_selector/change_role?school_user_id=1&amp;user_equivalent_id=3"><p>Child One</p></a>';
const LESSONS =
  month(
    "2026-10",
    card({ date: "20 października, wtorek" }),
    card({ date: "27 października, wtorek" }),
    card({ date: "6 października, wtorek" }),
  ) + month("2026-12", card({ date: "1 grudnia, wtorek" }));

const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const BLOCKED = fixture("activenow-blocked.html");
const FORBIDDEN = fixture("activenow-forbidden.txt");
const NO_TOKEN = fixture("activenow-no-token.html");
const BLOCK_MESSAGE =
  "ActiveNow: HTTP 403, access temporarily blocked by ActiveNow (from the Kody network; clears within about 1 hour)";

type Answer = { status?: number; location?: string; body?: string; cookie?: string };

const happy: Record<string, Answer> = {
  "GET /users/sign_in": { body: LOGIN_FORM, cookie: "pre=1" },
  "POST /users/sign_in": { status: 302, location: "/role_selector/choose_user_role", cookie: "sess=abc" },
  "GET /role_selector/choose_user_role": { body: PICKER },
  "POST /role_selector/change_role": { status: 302, location: "/client_panel/upcoming_classes" },
  "GET /client_panel/upcoming_classes": { body: "panel" },
  "GET /client_panel/all_events/events": { body: LESSONS },
};

function setup(answers: Record<string, Answer>, group: string = "Child One") {
  const runtime = fakeRuntime({
    secrets: SECRETS,
    now: new Date("2026-10-20T08:00:00Z"),
    respond: (input, init) => {
      const answer = answers[`${init?.method ?? "GET"} ${new URL(input).pathname}`] ?? { status: 404, body: "missing" };
      const headers = new Headers();
      if (answer.location) headers.set("location", answer.location);
      if (answer.cookie) headers.append("set-cookie", `${answer.cookie}; path=/; HttpOnly`);
      return new Response(answer.body ?? "", { status: answer.status ?? 200, headers });
    },
  });
  const base = activityTargets(testConfig()).targets[0]!;
  const target = { ...base, account: { ...base.account, group } };
  return { runtime, source: createActiveNowSource(runtime, target, "UTC") };
}

const headerOf = (init: RequestInit | undefined, name: string): string | null => new Headers(init?.headers).get(name);

describe("createActiveNowSource", () => {
  it("logs in with the secret values, opens the profile and gives the Sessions of the 14-day window", async () => {
    const { source, runtime } = setup(happy);
    const sessions = await source.sessions();
    expect(sessions.map((s) => [s.start, s.activity, s.place, s.status])).toEqual([
      ["2026-10-20T15:00", "Choir", "Example Hall", "planned"],
      ["2026-10-27T15:00", "Choir", "Example Hall", "planned"],
    ]);
    const login = runtime.requests.find((r) => r.init?.method === "POST" && r.input.endsWith("/users/sign_in"));
    expect(login?.init?.body).toBe(
      "authenticity_token=tok%2B%2F%3D&user%5Bemail%5D=login-one&user%5Bpassword%5D=password+one",
    );
    const role = runtime.requests.find((r) => r.input.includes("change_role"));
    expect(role?.input).toMatch(/user_equivalent_id=3$/);
    expect(headerOf(role?.init, "x-csrf-token")).toBe("csrf1");
  });

  it("sends the cookies of the login with the later requests", async () => {
    const { source, runtime } = setup(happy);
    await source.sessions();
    expect(headerOf(runtime.requests.at(-1)?.init, "cookie")).toMatch(/sess=abc/);
  });

  it("rejects a login that comes back to the form", async () => {
    const { source } = setup({ ...happy, "POST /users/sign_in": { body: LOGIN_FORM } });
    await expect(source.sessions()).rejects.toThrow(/login rejected/);
  });

  it("reports a login page without a token as a changed site", async () => {
    const { source } = setup({ ...happy, "GET /users/sign_in": { body: NO_TOKEN } });
    await expect(source.sessions()).rejects.toThrow(/login form not found/);
  });

  it("reports the ActiveNow block page as a temporary block and sends no second request", async () => {
    const { source, runtime } = setup({ ...happy, "GET /users/sign_in": { status: 403, body: BLOCKED } });
    await expect(source.sessions()).rejects.toThrow(BLOCK_MESSAGE);
    expect(runtime.requests).toHaveLength(1);
  });

  it("reports a block page at the login POST", async () => {
    const { source } = setup({ ...happy, "POST /users/sign_in": { status: 403, body: BLOCKED } });
    await expect(source.sessions()).rejects.toThrow(BLOCK_MESSAGE);
  });

  it("reports a plain Forbidden 403 with the status and the path", async () => {
    const { source } = setup({ ...happy, "GET /users/sign_in": { status: 403, body: FORBIDDEN } });
    await expect(source.sessions()).rejects.toThrow("ActiveNow: HTTP 403 from /users/sign_in");
  });

  it("reports another failing status of the login page with the path, not as a changed site", async () => {
    const { source } = setup({ ...happy, "GET /users/sign_in": { status: 503, body: NO_TOKEN } });
    await expect(source.sessions()).rejects.toThrow("ActiveNow: HTTP 503 from /users/sign_in");
  });

  it("reports a failing profile request with its path", async () => {
    const { source } = setup({ ...happy, "POST /role_selector/change_role": { status: 500 } });
    await expect(source.sessions()).rejects.toThrow("ActiveNow: HTTP 500 from /role_selector/change_role");
  });

  it("reports a login that has no profile of the Child", async () => {
    const { source } = setup({ ...happy, "GET /role_selector/choose_user_role": { body: PICKER.replace("Child One", "Other") } });
    await expect(source.sessions()).rejects.toThrow(/profile of the Child not found/);
  });

  it("goes straight to the lessons when the login has one Child", async () => {
    const { source, runtime } = setup({ ...happy, "POST /users/sign_in": { status: 302, location: "/client_panel/upcoming_classes" } });
    expect(await source.sessions()).toHaveLength(2);
    expect(runtime.requests.some((r) => r.input.includes("change_role"))).toBe(false);
  });

  it("reports a lessons page that fails with its status", async () => {
    const { source } = setup({ ...happy, "GET /client_panel/all_events/events": { status: 500 } });
    await expect(source.sessions()).rejects.toThrow("ActiveNow: HTTP 500 from /client_panel/all_events/events");
  });

  it("stops a redirect loop", async () => {
    const { source } = setup({ ...happy, "GET /users/sign_in": { status: 302, location: "/users/sign_in" } });
    await expect(source.sessions()).rejects.toThrow(/Too many redirects/);
  });

  it("rejects when a secret is missing", async () => {
    const runtime = fakeRuntime({ secrets: {} });
    const target = activityTargets(testConfig()).targets[0]!;
    await expect(createActiveNowSource(runtime, target, "UTC").sessions()).rejects.toThrow(/CHILD1_ACTIVENOW_LOGIN/);
  });

  it("rejects an Account without an Activity", async () => {
    const { runtime } = setup(happy);
    const target = { ...activityTargets(testConfig()).targets[0]!, activities: [] };
    await expect(createActiveNowSource(runtime, target, "UTC").sessions()).rejects.toThrow(/no enabled Activity/);
  });
});

describe("the profile picker after the login", () => {
  const FORMS = fixture("activenow-role-picker-forms.html");
  const LINKS = fixture("activenow-role-picker-links.html");
  const MENU_PANEL = fixture("activenow-client-panel.html");
  const forms = (html: string = FORMS): Record<string, Answer> => ({ ...happy, "GET /role_selector/choose_user_role": { body: html } });
  const sent = (runtime: ReturnType<typeof setup>["runtime"]): string[] =>
    runtime.requests.map((r) => `${r.init?.method ?? "GET"} ${new URL(r.input).pathname}${new URL(r.input).search}`);
  const profilePosts = (runtime: ReturnType<typeof setup>["runtime"]): string[] => sent(runtime).filter((line) => line.startsWith("POST /role_selector"));

  const open = (runtime: ReturnType<typeof setup>["runtime"], profile: string) =>
    openActiveNowPanel(createHttp(runtime), "https://activenow.example.org", { login: "login-one", password: "password one" }, profile);

  it("submits the form of the second profile with its hidden fields and the token of the form in the header", async () => {
    const { source, runtime } = setup(forms(), "Child Two");
    expect(await source.sessions()).toHaveLength(2);
    expect(profilePosts(runtime)).toEqual(["POST /role_selector/change_role?school_user_id=101&user_equivalent_id=202"]);
    const post = runtime.requests.find((r) => r.input.includes("change_role"));
    expect(post?.init?.body).toBe("authenticity_token=fake_csrf_token_0000000002");
    expect(headerOf(post?.init, "x-csrf-token")).toBe("fake_csrf_token_0000000002");
    expect(sent(runtime).at(-1)).toBe("GET /client_panel/all_events/events?around_now=true");
  });

  it("still opens the profile of the previous link picker", async () => {
    const { source, runtime } = setup(forms(LINKS), "Child Two");
    expect(await source.sessions()).toHaveLength(2);
    expect(profilePosts(runtime)).toEqual(["POST /role_selector/change_role?school_user_id=101&user_equivalent_id=202"]);
  });

  it("goes straight to the lessons when the client panel has a profile menu, and sends no profile request", async () => {
    const answers = { ...happy, "POST /users/sign_in": { status: 302, location: "/client_panel/upcoming_classes" }, "GET /client_panel/upcoming_classes": { body: MENU_PANEL } };
    const { source, runtime } = setup(answers, "Child Two");
    expect(await source.sessions()).toHaveLength(2);
    expect(profilePosts(runtime)).toEqual([]);
  });

  it("does not take a client panel with profile forms in its menu for a picker", async () => {
    const menu = MENU_PANEL.replace(/<a href="(\/role_selector[^"]*)"><p>(Child \w+)<\/p><\/a>/g, '<form method="post" action="$1"><button>$2</button><input type="hidden" name="authenticity_token" value="x"></form>');
    const { source, runtime } = setup({ ...happy, "POST /users/sign_in": { status: 302, location: "/client_panel/upcoming_classes" }, "GET /client_panel/upcoming_classes": { body: menu } }, "Child Two");
    expect(menu).toContain("<form");
    await source.sessions();
    expect(profilePosts(runtime)).toEqual([]);
  });

  it("rejects a profile that no form names, and sends no profile request and no lessons request", async () => {
    const { source, runtime } = setup(forms(), "Child Three");
    await expect(source.sessions()).rejects.toThrow(/profile selection: profile of the Child not found/);
    expect(sent(runtime).some((line) => line.includes("change_role") || line.includes("all_events"))).toBe(false);
  });

  it("rejects a profile that two forms name", async () => {
    const { source, runtime } = setup(forms(FORMS.replace("Child Two", "Child One")), "Child One");
    await expect(source.sessions()).rejects.toThrow(/profile selection: more than one profile/);
    expect(profilePosts(runtime)).toEqual([]);
  });

  it("names the profile picker when the markup has no supported control", async () => {
    const { source, runtime } = setup(forms('<div id="role-selector"></div><div class="profile">Child One</div>'));
    await expect(source.sessions()).rejects.toThrow(/profile picker: no supported profile control/);
    expect(sent(runtime).some((line) => line.includes("all_events"))).toBe(false);
  });

  it("rejects a picker that comes back after the profile choice, and reads no lessons", async () => {
    const answers = { ...forms(), "POST /role_selector/change_role": { status: 302, location: "/role_selector/choose_user_role" } };
    const { source, runtime } = setup(answers, "Child Two");
    await expect(source.sessions()).rejects.toThrow(/profile selection: the profile picker came back/);
    expect(sent(runtime).some((line) => line.includes("all_events"))).toBe(false);
  });

  it("rejects an unknown page after the profile choice", async () => {
    const answers = { ...forms(), "POST /role_selector/change_role": { status: 302, location: "/welcome" }, "GET /welcome": { body: "<p>hi</p>" } };
    const { source } = setup(answers, "Child Two");
    await expect(source.sessions()).rejects.toThrow(/profile selection: the page after the profile choice is not the client panel/);
  });

  it("reports the login form after the profile choice as a login redirect", async () => {
    const answers = { ...forms(), "POST /role_selector/change_role": { body: LOGIN_FORM } };
    const { runtime } = setup(answers, "Child Two");
    await expect(open(runtime, "Child Two")).rejects.toBeInstanceOf(ActiveNowLoginRedirectError);
  });

  it("rejects an unknown page after the login", async () => {
    const { source } = setup({ ...happy, "POST /users/sign_in": { status: 302, location: "/welcome" }, "GET /welcome": { body: "<p>hi</p>" } });
    await expect(source.sessions()).rejects.toThrow(/the page after login is not a known page/);
  });

  it("rejects a form action at another origin and sends it nowhere", async () => {
    const other = FORMS.replace('action="/role_selector/change_role?school_user_id=101&amp;user_equivalent_id=202"', 'action="https://other.example.org/role_selector/change_role?school_user_id=101"');
    const { source, runtime } = setup(forms(other), "Child Two");
    await expect(source.sessions()).rejects.toThrow(/not at the origin of the site/);
    expect(runtime.requests.some((r) => r.input.includes("other.example.org"))).toBe(false);
  });

  it("never submits the sign-out form, also when its text is the profile name", async () => {
    const { source, runtime } = setup(forms(), "Wyloguj");
    await expect(source.sessions()).rejects.toThrow(/profile of the Child not found/);
    expect(sent(runtime).some((line) => line.includes("sign_out"))).toBe(false);
  });

  it("keeps the page type and the final URL in the error of a picker", async () => {
    const { runtime } = setup(forms(), "Child Three");
    const error = await open(runtime, "Child Three").catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(ActiveNowLandingError);
    expect(error).toMatchObject({ pageType: "picker", finalUrl: "https://activenow.example.org/role_selector/choose_user_role" });
  });
});
