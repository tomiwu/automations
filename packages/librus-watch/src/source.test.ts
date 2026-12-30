import { fakeRuntime } from "@automations/shared";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createLibrusSource, fingerprint, lessonItem, timetableWeeks } from "./source.ts";
import { dispositionFileName, landingUrl, LibrusTimeoutError, loginIframeSource } from "./session.ts";
import { lesson } from "./test-fixtures.ts";

const ORIGIN = "https://school.example.org";
const account = { origin: ORIGIN, login_secret: "CHILD1_LIBRUS_LOGIN", password_secret: "CHILD1_LIBRUS_PASSWORD" };
const secrets = { CHILD1_LIBRUS_LOGIN: "login-value", CHILD1_LIBRUS_PASSWORD: "password-value" };

const PORTAL_SPA = readFileSync(new URL("./fixtures/portal-spa-2026-11.html", import.meta.url), "utf8");
const SPA_LOGIN_URL = "https://synergia.librus.pl/loguj/portalRodzina?layout_version=2";

type Handler = (url: URL, init?: RequestInit) => Response | undefined;

function librus(handlers: Handler[] = [], options: { reject?: boolean } = {}) {
  const runtime = fakeRuntime({
    secrets,
    now: new Date("2026-01-07T10:00:00Z"),
    respond: (input, init) => {
      const url = new URL(input);
      if (url.host === "portal.librus.pl") {
        return new Response(PORTAL_SPA, { headers: { "set-cookie": "portal=1; Path=/" } });
      }
      if (url.host === "synergia.librus.pl") {
        return new Response("", { status: 302, headers: { location: "https://api.librus.pl/form" } });
      }
      if (url.host === "api.librus.pl" && init?.method === "POST") {
        const reply = options.reject ? { status: "error" } : { status: "ok", goTo: "/landing" };
        return new Response(JSON.stringify(reply));
      }
      if (url.pathname === "/form") return new Response("", { status: 302, headers: { location: "/form2", "set-cookie": "a=b; Path=/" } });
      if (url.pathname === "/form2") return new Response("form");
      if (url.pathname === "/landing") return new Response("ok", { headers: { "set-cookie": ["SID=1; Path=/", "SID=deleted; Path=/x; Max-Age=0"].join(", ") } });
      for (const handler of handlers) {
        const response = handler(url, init);
        if (response) return response;
      }
      return new Response("not found", { status: 404 });
    },
  });
  return runtime;
}

const json = (body: unknown) => new Response(JSON.stringify(body));

describe("dispositionFileName", () => {
  it.each([
    [null, undefined],
    ["attachment", undefined],
    ['attachment; filename="druga strona.pdf"', "druga strona.pdf"],
    ["attachment; filename=plain.pdf; size=3", "plain.pdf"],
    ["attachment; filename=\"x.pdf\"; filename*=UTF-8''zdj%C4%99cie.jpg", "zdjęcie.jpg"],
    ["attachment; filename*=utf-8''bad%E0%A4%A", "bad%E0%A4%A"],
  ])("reads %s", (header, name) => {
    expect(dispositionFileName(header)).toBe(name);
  });
});

describe("LibrusSource", () => {
  it("logs in with the secrets of the Account and reads grades", async () => {
    const runtime = librus([(url) => (url.pathname === "/przegladaj_oceny/uczen" ? new Response('<table><tr><td></td><td>Math</td><td><a class="ocena" href="/szczegoly/5">5</a></td></tr></table>') : undefined)]);
    const source = createLibrusSource(runtime, account, { timezone: "UTC" });
    expect(await source.currentItems("grades")).toEqual([{ id: "5", subject: "Math", grade: "5", date: "", category: "", teacher: "" }]);
    const post = runtime.requests.find((r) => r.init?.method === "POST");
    expect(String(post?.init?.body)).toBe("action=login&login=login-value&pass=password-value");
    expect((post?.init?.headers as Record<string, string>)["x-baner"]).toBeTruthy();
    await source.currentItems("grades");
    expect(runtime.requests.filter((r) => r.init?.method === "POST")).toHaveLength(1);
  });

  it("fails with a clear error when the portal has no iframe and no config", async () => {
    const runtime = fakeRuntime({ secrets, now: new Date("2026-01-07T10:00:00Z"), respond: () => new Response("<div id=\"root\"></div>") });
    const source = createLibrusSource(runtime, account, { timezone: "UTC" });
    await expect(source.currentItems("grades")).rejects.toThrow("Librus: login iframe not found (portal changed?)");
  });

  it("keeps the cookies of a redirect and sends them to the next hop", async () => {
    const runtime = librus();
    await createLibrusSource(runtime, account, { timezone: "UTC" }).currentItems("grades").catch(() => undefined);
    const next = runtime.requests.find((r) => r.input.endsWith("/form2"));
    expect((next?.init?.headers as Record<string, string>).cookie).toBe("a=b");
  });

  it("rejects when the login is rejected", async () => {
    const runtime = librus([], { reject: true });
    await expect(createLibrusSource(runtime, account, { timezone: "UTC" }).currentItems("grades")).rejects.toThrow("login rejected");
  });

  it("resolves names for homework and keeps only entries inside the window", async () => {
    const runtime = librus([
      (url) =>
        url.pathname.endsWith("/HomeWorks")
          ? json({ HomeWorks: [
              { Id: 1, Content: "Read", Date: "2026-01-09", Category: { Id: 2 }, Subject: { Id: 3 }, CreatedBy: { Id: 4 } },
              { Id: 2, Content: "Old", Date: "2025-12-01", Category: { Id: 2 }, Subject: { Id: 3 }, CreatedBy: { Id: 4 } },
            ] })
          : undefined,
      (url) => (url.pathname.endsWith("/Users/4") ? json({ User: { FirstName: "Teacher", LastName: "One" } }) : undefined),
      (url) => (url.pathname.endsWith("/Subjects/3") ? json({ Subject: { Name: "Math" } }) : undefined),
      (url) => (url.pathname.endsWith("/HomeWorks/Categories/2") ? json({ Category: { Name: "Test" } }) : undefined),
    ]);
    const source = createLibrusSource(runtime, account, { timezone: "UTC" });
    const [entry, ...rest] = await source.currentItems("homework");
    expect(rest).toEqual([]);
    expect(entry).toMatchObject({ id: "1", category: "Test", subject: "Math", teacher: "Teacher One" });
    expect(runtime.requests.filter((r) => r.input.includes("/Users/4"))).toHaveLength(1);
  });

  describe("name cache", () => {
    const handlers = (): Handler[] => [
      (url) => (url.pathname.endsWith("/HomeWorks") ? json({ HomeWorks: [{ Id: 1, Content: "Read", Date: "2026-01-09", Category: { Id: 2 }, Subject: { Id: 3 }, CreatedBy: { Id: 4 } }] }) : undefined),
      (url) => (url.pathname.endsWith("/Users/4") ? json({ User: { FirstName: "Teacher", LastName: "One" } }) : undefined),
      (url) => (url.pathname.endsWith("/Subjects/3") ? json({ Subject: { Name: "Math" } }) : undefined),
      (url) => (url.pathname.endsWith("/HomeWorks/Categories/2") ? json({ Category: { Name: "Test" } }) : undefined),
    ];
    const lookups = (runtime: ReturnType<typeof librus>) =>
      runtime.requests.filter((r) => /\/(Users|Subjects)\/\d|Categories\/\d/.test(r.input)).length;

    function memoryStore() {
      const data = new Map<string, string>();
      return { data, get: async (key: string) => data.get(key), set: async (key: string, value: string) => void data.set(key, value) };
    }

    it("makes 0 name fetches in the second run with the same IDs", async () => {
      const store = memoryStore();
      const names = { store, key: "librus-names:a1" };
      const first = librus(handlers());
      const one = await createLibrusSource(first, account, { timezone: "UTC", names }).currentItems("homework");
      expect(lookups(first)).toBe(3);
      const second = librus(handlers());
      const two = await createLibrusSource(second, account, { timezone: "UTC", names }).currentItems("homework");
      expect(lookups(second)).toBe(0);
      expect(two).toEqual(one);
    });

    it("fetches a name again after the TTL", async () => {
      const store = memoryStore();
      const names = { store, key: "k", ttlMs: 7 * 86_400_000 };
      await createLibrusSource(librus(handlers()), account, { timezone: "UTC", names }).currentItems("homework");
      const soon = librus(handlers());
      soon.setNow(new Date("2026-01-13T10:00:00Z"));
      await createLibrusSource(soon, account, { timezone: "UTC", names }).currentItems("homework");
      expect(lookups(soon)).toBe(0);
      const late = librus(handlers());
      late.setNow(new Date("2026-01-14T10:00:01Z"));
      await createLibrusSource(late, account, { timezone: "UTC", names }).currentItems("homework");
      expect(lookups(late)).toBe(3);
    });
  });

  it("reads trips, absences and substitutions", async () => {
    const runtime = librus([
      (url) => (url.pathname.endsWith("/SchoolTrips") ? json({ Data: [{ id: 1, termFrom: "2026-01-10" }] }) : undefined),
      (url) => (url.pathname.endsWith("/TeacherFreeDays") ? json({ TeacherFreeDays: [{ Id: 1, DateFrom: "2026-01-10", Teacher: { Id: 4 } }] }) : undefined),
      (url) => (url.pathname.endsWith("/Substitutions") ? json({ Substitutions: [{ Id: 1, OrgDate: "2026-01-10", OrgSubject: { Id: 3 }, Subject: { Id: 3 }, OrgTeacher: { Id: 4 }, Teacher: { Id: 4 } }] }) : undefined),
      (url) => (url.pathname.endsWith("/Users/4") ? json({ User: { FirstName: "Teacher", LastName: "One" } }) : undefined),
      (url) => (url.pathname.endsWith("/Subjects/3") ? json({ Subject: { Name: "Math" } }) : undefined),
    ]);
    const source = createLibrusSource(runtime, account, { timezone: "UTC" });
    expect(await source.currentItems("trips")).toHaveLength(1);
    expect((await source.currentItems("absences"))[0]).toMatchObject({ teacher: "Teacher One", hash: expect.any(String) });
    expect((await source.currentItems("substitutions"))[0]).toMatchObject({ orgSubject: "Math", teacher: "Teacher One" });
  });

  it("does not cache a failed name lookup", async () => {
    let calls = 0;
    const runtime = librus([
      (url) => (url.pathname.endsWith("/HomeWorks") ? json({ HomeWorks: [{ Id: 1, Date: "2026-01-09", Subject: { Id: 3 } }] }) : undefined),
      (url) => (url.pathname.endsWith("/Subjects/3") ? (calls++ === 0 ? json({}) : json({ Subject: { Name: "Math" } })) : undefined),
    ]);
    const source = createLibrusSource(runtime, account, { timezone: "UTC" });
    await expect(source.currentItems("homework")).rejects.toThrow("no name for Subjects/3");
    expect((await source.currentItems("homework"))[0]?.subject).toBe("Math");
  });

  it("opens a message body", async () => {
    const runtime = librus([(url) => (url.pathname.startsWith("/wiadomosci/1/5/m%201/") ? new Response('<div class="container-message-content">Hi</div>') : undefined)]);
    expect(await createLibrusSource(runtime, account, { timezone: "UTC" }).messageBody("m 1")).toBe("Hi");
  });

  it("downloads an attachment through the GetFile page in two requests on the same session", async () => {
    const bytes = new Uint8Array([0x25, 0x50, 0x44, 0x46]);
    const GET_FILE = "https://sandbox.librus.pl/GetFile/key-1";
    const runtime = librus([
      (url) => (url.pathname === "/wiadomosci/pobierz_zalacznik/11/22" ? new Response("", { status: 302, headers: { location: GET_FILE } }) : undefined),
      (url) => (url.href === GET_FILE ? new Response("<html>Pobieranie plików</html>", { headers: { "content-type": "text/html" } }) : undefined),
      (url) =>
        url.href === `${GET_FILE}/get`
          ? new Response(bytes, { headers: { "content-type": "application/pdf", "content-disposition": 'attachment; filename="sample.pdf"' } })
          : undefined,
    ]);
    const source = createLibrusSource(runtime, account, { timezone: "UTC" });
    await source.currentItems("grades");
    const before = runtime.requests.length;
    expect(await source.fetchAttachment("/wiadomosci/pobierz_zalacznik/11/22", 100)).toEqual({ bytes, fileName: "sample.pdf" });
    const download = runtime.requests.slice(before);
    expect(download.map((r) => r.input)).toEqual([`${ORIGIN}/wiadomosci/pobierz_zalacznik/11/22`, GET_FILE, `${GET_FILE}/get`]);
    expect((download[0]?.init?.headers as Record<string, string>).referer).toBe(`${ORIGIN}/wiadomosci/1/5/11/f0`);
    expect(runtime.requests.filter((r) => r.init?.method === "POST")).toHaveLength(1);
  });

  it("returns a file answered directly, and rejects empty, failed, page or oversized answers", async () => {
    const pdf = new Uint8Array([1, 2, 3]);
    const runtime = librus([
      (url) => (url.pathname === "/file/direct" ? new Response(pdf, { headers: { "content-disposition": "attachment; filename*=UTF-8''zdj%C4%99cie%201.jpg" } }) : undefined),
      (url) => (url.pathname === "/file/empty" ? new Response(new Uint8Array()) : undefined),
      (url) => (url.pathname === "/file/missing" ? new Response("", { status: 404 }) : undefined),
      (url) => (url.pathname === "/file/page" ? new Response("<html></html>", { headers: { "content-type": "text/html; charset=utf-8" } }) : undefined),
      (url) => (url.pathname === "/file/big" ? new Response(pdf, { headers: { "content-length": "3" } }) : undefined),
    ]);
    const source = createLibrusSource(runtime, account, { timezone: "UTC" });
    await source.currentItems("grades");
    expect(await source.fetchAttachment("file/direct")).toEqual({ bytes: pdf, fileName: "zdjęcie 1.jpg" });
    await expect(source.fetchAttachment("/file/empty")).rejects.toThrow("empty file");
    await expect(source.fetchAttachment("/file/missing")).rejects.toThrow("HTTP 404");
    await expect(source.fetchAttachment("/file/page")).rejects.toThrow("a page, not a file");
    await expect(source.fetchAttachment("/file/big", 2)).rejects.toThrow("over the size limit");
  });

  it("reads the timetable of the next 14 days", async () => {
    const week = (date: string) => json({ Timetable: { [date]: [[{ LessonNo: "1", HourFrom: "08:00", HourTo: "08:45", Subject: { Name: "Math" } }]] } });
    const runtime = librus([
      (url) => (url.search === "?weekStart=2026-01-05" ? week("2026-01-07") : undefined),
      (url) => (url.search === "?weekStart=2026-01-12" ? json({ Timetable: {} }) : undefined),
      (url) => (url.search === "?weekStart=2026-01-19" ? week("2026-01-20") : undefined),
    ]);
    const source = createLibrusSource(runtime, account, { timezone: "UTC" });
    const { lessons, error } = await source.fullTimetable();
    expect(error).toBeUndefined();
    expect(lessons.map((l) => l.date)).toEqual(["2026-01-07", "2026-01-20"]);
  });

  it("reads each timetable range once in a run", async () => {
    const runtime = librus([(url) => (url.pathname.endsWith("/Timetables") ? json({ Timetable: {} }) : undefined)]);
    const source = createLibrusSource(runtime, account, { timezone: "UTC" });
    const first = source.fullTimetable();
    expect(source.fullTimetable()).toBe(first);
    await first;
    const count = runtime.requests.length;
    await source.fullTimetable();
    await source.timetable("2026-01-07", "2026-01-07");
    expect(runtime.requests.length).toBe(count + 1);
  });

  it("gives an empty timetable and the reason when Librus fails", async () => {
    const runtime = librus([], { reject: true });
    const result = await createLibrusSource(runtime, account, { timezone: "UTC" }).fullTimetable();
    expect(result.lessons).toEqual([]);
    expect(result.error).toContain("login rejected");
  });

  it("fails fast after a timeout", async () => {
    const runtime = fakeRuntime({
      secrets,
      respond: () => {
        throw Object.assign(new Error("slow"), { name: "TimeoutError" });
      },
    });
    const source = createLibrusSource(runtime, account, { timezone: "UTC", sleep: async () => undefined });
    await expect(source.currentItems("grades")).rejects.toBeInstanceOf(LibrusTimeoutError);
    const count = runtime.requests.length;
    await expect(source.currentItems("grades")).rejects.toBeInstanceOf(LibrusTimeoutError);
    expect(runtime.requests.length).toBe(count);
  });

  it("rejects a page without access and an answer that is not JSON", async () => {
    const runtime = librus([
      (url) => (url.pathname === "/wiadomosci" ? new Response("Brak dostępu") : undefined),
      (url) => (url.pathname.endsWith("/SchoolTrips") ? new Response("<html>") : undefined),
      (url) => (url.pathname.endsWith("/Calendars/TeacherFreeDays") ? new Response("Brak dostępu") : undefined),
    ]);
    const source = createLibrusSource(runtime, account, { timezone: "UTC" });
    await expect(source.currentItems("messages")).rejects.toThrow("no access");
    await expect(source.currentItems("trips")).rejects.toThrow("unexpected response");
    await expect(source.currentItems("absences")).rejects.toThrow("no access");
  });

  it("loops on redirects only up to a limit", async () => {
    const runtime = librus([(url) => (url.pathname === "/wiadomosci" ? new Response("", { status: 302, headers: { location: "/wiadomosci" } }) : undefined)]);
    await expect(createLibrusSource(runtime, account, { timezone: "UTC" }).currentItems("messages")).rejects.toThrow("too many redirects");
  });
});

describe("helpers", () => {
  it("lessonItem builds the ID and the hash", () => {
    expect(lessonItem(lesson("2026-01-09", 2, "Math", { status: "substitution", substituteTeacher: "Teacher Two" }))).toMatchObject({
      id: "2026-01-09:2",
      hash: "substitution|Teacher Two",
    });
  });

  it("fingerprint is stable and differs for different text", () => {
    expect(fingerprint("a")).toBe(fingerprint("a"));
    expect(fingerprint("a")).not.toBe(fingerprint("b"));
  });

  it("timetableWeeks lists the Mondays", () => {
    expect(timetableWeeks("2026-01-07", "2026-01-20")).toEqual(["2026-01-05", "2026-01-12", "2026-01-19"]);
  });

  it("landingUrl checks the answer of the login form", () => {
    expect(landingUrl('{"status":"ok","goTo":"/x"}', 200, "https://a.example/form")).toBe("https://a.example/x");
    expect(() => landingUrl("nope", 500, "https://a.example/")).toThrow("HTTP 500");
    expect(() => landingUrl('{"status":"error"}', 200, "https://a.example/")).toThrow("login rejected");
  });
});

describe("loginIframeSource", () => {
  it("reads the login URL from the config of the JS portal (no iframe in the HTML)", () => {
    expect(PORTAL_SPA).not.toContain("<iframe");
    expect(loginIframeSource(PORTAL_SPA)).toBe(SPA_LOGIN_URL);
  });

  it("decodes escaped slashes in the config and ignores a foreign login URL", () => {
    const config = (url: string) => `<script>window.__PORTAL_CONFIG__ = {"VITE_SYNERGIA_LOGIN_URL_FAMILY":"${url}"}</script>`;
    expect(loginIframeSource(config("https:\\/\\/synergia.librus.pl\\/loguj\\/portalRodzina"))).toBe("https://synergia.librus.pl/loguj/portalRodzina");
    expect(loginIframeSource(config("https://evil.example.com/loguj/x"))).toBeUndefined();
  });

  it("prefers an iframe over the config", () => {
    expect(loginIframeSource(`<iframe id="caLoginIframe" src="https://api.librus.pl/form"></iframe>${PORTAL_SPA}`)).toBe("https://api.librus.pl/form");
  });

  it("finds the iframe of the current portal by its src and decodes the ampersand", () => {
    const html =
      '<iframe title="Zaloguj do Synergii - formularz" class="x__iframe " src="https://synergia.librus.pl/loguj/portalRodzina?layout_version=2&amp;v=1793712592" allow="publickey-credentials-get"></iframe>';
    expect(loginIframeSource(html)).toBe("https://synergia.librus.pl/loguj/portalRodzina?layout_version=2&v=1793712592");
  });

  it("still finds the old iframe by its id", () => {
    expect(loginIframeSource('<iframe id="caLoginIframe" src="https://api.librus.pl/form"></iframe>')).toBe("https://api.librus.pl/form");
  });

  it("ignores other iframes and returns nothing without a login iframe", () => {
    expect(loginIframeSource('<iframe src="https://ads.example.com/banner"></iframe>')).toBeUndefined();
  });

  it("reads meetings and days off with one fetch each, and keeps only current ones", async () => {
    const runtime = librus([
      (url) => (url.pathname.endsWith("/ParentTeacherConferences") ? json({ ParentTeacherConferences: [
        { Id: 1, Date: "2026-01-20", Time: "17:00", Topic: "Open day", Room: "5", Teacher: { Id: 4 } },
        { Id: 2, Date: "2025-12-01", Topic: "Old" },
      ] }) : undefined),
      (url) => (url.pathname.endsWith("/SchoolFreeDays") ? json({ SchoolFreeDays: [{ Id: 1, DateFrom: "2026-02-10", DateTo: "2026-02-14", Name: "Break" }, { Id: 2, DateFrom: "2025-12-01", DateTo: "2025-12-02" }] }) : undefined),
      (url) => (url.pathname.endsWith("/ClassFreeDays") ? json({ ClassFreeDays: [{ Id: 3, DateFrom: "2026-01-12", Name: "Trip day" }] }) : undefined),
      (url) => (url.pathname.endsWith("/Users/4") ? json({ User: { FirstName: "Teacher", LastName: "One" } }) : undefined),
    ]);
    const source = createLibrusSource(runtime, account, { timezone: "UTC" });
    const before = runtime.requests.length;
    expect(await source.currentItems("meetings")).toEqual([
      expect.objectContaining({ id: "1", date: "2026-01-20", start: "17:00", topic: "Open day", room: "5", teacher: "Teacher One" }),
    ]);
    expect(await source.currentItems("schoolFreeDays")).toEqual([expect.objectContaining({ id: "1", from: "2026-02-10", to: "2026-02-14", name: "Break" })]);
    expect(await source.currentItems("classFreeDays")).toEqual([expect.objectContaining({ id: "3", from: "2026-01-12", to: "2026-01-12" })]);
    const paths = runtime.requests.slice(before).map((r) => new URL(r.input).pathname.split("/").pop());
    expect(paths.filter((p) => ["ParentTeacherConferences", "SchoolFreeDays", "ClassFreeDays"].includes(p ?? ""))).toHaveLength(3);
  });

  it("changes the hash of a meeting when its date changes", async () => {
    const row = (date: string) => ({ ParentTeacherConferences: [{ Id: 1, Date: date, Topic: "Open day" }] });
    const hashOf = async (date: string) => {
      const runtime = librus([(url) => (url.pathname.endsWith("/ParentTeacherConferences") ? json(row(date)) : undefined)]);
      return (await createLibrusSource(runtime, account, { timezone: "UTC" }).currentItems("meetings"))[0]?.hash;
    };
    expect(await hashOf("2026-01-20")).not.toBe(await hashOf("2026-01-21"));
  });
});
