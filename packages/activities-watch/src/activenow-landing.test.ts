import { describe, expect, it } from "vitest";
import { asPanel, classifyPage, profileRequest, type PageType } from "./activenow-landing.ts";
import { fixtureText } from "./test-fixtures-landing.ts";

const ORIGIN = "https://activenow.example.org";
const url = (path: string): string => `${ORIGIN}${path}`;
const FORMS = fixtureText("activenow-role-picker-forms.html");
const LINKS = fixtureText("activenow-role-picker-links.html");
const PANEL = fixtureText("activenow-client-panel.html");
const LOGIN = '<form action="/users/sign_in"><input type="password" name="user[password]"></form>';

describe("classifyPage", () => {
  it.each<[string, string, string, PageType]>([
    ["the login form", LOGIN, "/users/sign_in", "login"],
    ["a login form at a panel path", LOGIN, "/client_panel/x", "login"],
    ["a picker with forms at the picker path", FORMS, "/role_selector/choose_user_role", "picker"],
    ["a picker with forms at another path", FORMS, "/welcome", "picker"],
    ["a picker with links at another path", LINKS, "/users/sign_in", "picker"],
    ["a page at the picker path with unknown markup", "<p>nothing</p>", "/role_selector/choose_user_role", "picker"],
    ["a panel with a profile menu", PANEL, "/client_panel/upcoming_classes", "panel"],
    ["a panel with a wrapper at another path", PANEL, "/welcome", "panel"],
    ["a panel path without a wrapper", "<p>panel</p>", "/client_panel/upcoming_classes", "panel"],
    ["a panel path with profile forms in its menu", FORMS, "/client_panel/start", "panel"],
    ["a page with only the empty role selector element", '<div id="role-selector"></div>', "/welcome", "unknown"],
    ["a page without a final URL and without markup that we know", "<p>x</p>", "", "unknown"],
  ])("gives the type of %s", (_name, html, path, type) => {
    expect(classifyPage({ html, finalUrl: path.startsWith("/") ? url(path) : path })).toBe(type);
  });
});

describe("asPanel", () => {
  it("gives the panel only for a page that the classifier accepts as the client panel", () => {
    expect(asPanel({ html: PANEL, finalUrl: url("/client_panel/x") })).toBe(PANEL);
    expect(asPanel({ html: FORMS, finalUrl: url("/role_selector/choose_user_role") })).toBeNull();
    expect(asPanel({ html: LOGIN, finalUrl: url("/client_panel/x") })).toBeNull();
    expect(asPanel({ html: "<p>x</p>", finalUrl: "" })).toBeNull();
  });
});

describe("profileRequest", () => {
  it("gives the POST of the form of the profile, with the query and the hidden fields", () => {
    const request = profileRequest(FORMS, ORIGIN, "Child Two");
    expect(request.url).toBe(`${ORIGIN}/role_selector/change_role?school_user_id=101&user_equivalent_id=202`);
    expect(request.body).toBe("authenticity_token=fake_csrf_token_0000000002");
    expect(request.headers["x-csrf-token"]).toBe("fake_csrf_token_0000000002");
  });

  it("sends the CSRF meta tag in the header, and the token of the form in the body", () => {
    const withMeta = FORMS.replace("<title>", '<meta name="csrf-token" content="fake_csrf_meta_0000000009"><title>');
    const request = profileRequest(withMeta, ORIGIN, "Child One");
    expect(request.headers["x-csrf-token"]).toBe("fake_csrf_meta_0000000009");
    expect(request.body).toBe("authenticity_token=fake_csrf_token_0000000001");
  });

  it("sends every hidden field of the form", () => {
    const extra = FORMS.replace('<input type="hidden" name="authenticity_token" value="fake_csrf_token_0000000001">', '<input type="hidden" name="authenticity_token" value="fake_csrf_token_0000000001"><input type="hidden" name="role" value="parent">');
    expect(profileRequest(extra, ORIGIN, "Child One").body).toBe("authenticity_token=fake_csrf_token_0000000001&role=parent");
  });

  it("gives the POST of a link with the token of the page", () => {
    const request = profileRequest(LINKS, ORIGIN, "Child Two");
    expect(request.url).toBe(`${ORIGIN}/role_selector/change_role?school_user_id=101&user_equivalent_id=202`);
    expect(request.headers["x-csrf-token"]).toBe("fake_csrf_meta_0000000001");
    expect(request.body).toBe("authenticity_token=fake_csrf_meta_0000000001");
  });

  it("does not choose a default profile", () => {
    expect(() => profileRequest(FORMS, ORIGIN, null)).toThrow(/profile selection: profile of the Child not found/);
    expect(() => profileRequest(FORMS, ORIGIN, "Child Three")).toThrow(/profile selection: profile of the Child not found/);
  });

  it("rejects two profiles with the same name", () => {
    expect(() => profileRequest(FORMS.replace("Child Two", "Child One"), ORIGIN, "Child One")).toThrow(/profile selection: more than one profile/);
  });

  it("never gives the sign-out form", () => {
    expect(() => profileRequest(FORMS, ORIGIN, "Wyloguj")).toThrow(/profile of the Child not found/);
  });

  it("names the profile picker when it has no supported control", () => {
    expect(() => profileRequest("<div>Child One</div>", ORIGIN, "Child One")).toThrow(/profile picker: no supported profile control/);
  });

  it("rejects a form with another method", () => {
    expect(() => profileRequest(FORMS.replace('method="post" action="/role_selector/change_role?school_user_id=101&amp;user_equivalent_id=202"', 'method="get" action="/role_selector/change_role?school_user_id=101&amp;user_equivalent_id=202"'), ORIGIN, "Child Two")).toThrow(/profile selection: the form method is not POST/);
    expect(() => profileRequest(FORMS.replace('data-turbo="false" method="post" action="/role_selector/change_role?school_user_id=101&amp;user_equivalent_id=202"', 'action="/role_selector/change_role?school_user_id=101&amp;user_equivalent_id=202"'), ORIGIN, "Child Two")).toThrow(/form method is not POST/);
  });

  it("rejects a form without a CSRF token, and a link on a page without a CSRF meta tag", () => {
    expect(() => profileRequest(FORMS.replace('value="fake_csrf_token_0000000002"', 'value=""'), ORIGIN, "Child Two")).toThrow(/no CSRF token/);
    expect(() => profileRequest(LINKS.replace(/<meta name="csrf-token"[^>]*>/, ""), ORIGIN, "Child Two")).toThrow(/no CSRF token/);
  });

  it("rejects an action at another origin, and an action with another path", () => {
    const other = FORMS.replace('action="/role_selector/change_role?school_user_id=101&amp;user_equivalent_id=202"', 'action="https://other.example.org/role_selector/change_role?school_user_id=101"');
    expect(() => profileRequest(other, ORIGIN, "Child Two")).toThrow(/not at the origin of the site/);
    const path = FORMS.replace('action="/role_selector/change_role?school_user_id=101&amp;user_equivalent_id=202"', 'action="/other/change_role?school_user_id=101"');
    expect(() => profileRequest(path, ORIGIN, "Child Two")).toThrow(/action path is not the profile change/);
  });
});
