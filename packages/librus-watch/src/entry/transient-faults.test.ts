import { createFakePostgrest, type FakeFault, type FakePostgrest } from "@automations/librus-data/fake-postgrest";
import { exampleConfig, FAMILY_ID } from "@automations/librus-data/fixtures";
import { encryptCredential, importCredentialKey, newCredentialKey } from "@automations/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeKodyCredential } from "../../../shared/src/kody-fake.test-fixtures.ts";
import { duplicateEvents, flakyPackageStorage, journalSummary, recordFaultDemo, retriesByOperation, type FlakyPackageStorage } from "../../../shared/src/transient-fault.test-fixtures.ts";

const SUPABASE_SECRET = "sb_secret_FAKE0123456789";
const NOW = new Date("2026-01-07T10:00:00Z");

const world = vi.hoisted(() => ({
  server: undefined as unknown as { fetch: (input: string, init?: RequestInit) => Promise<Response> },
  storage: undefined as unknown as { open(): { get(key: string): Promise<unknown>; set(key: string, value: string): Promise<unknown> } },
  texts: [] as string[],
}));

vi.mock("kody:runtime", () => ({
  credential: async () =>
    fakeKodyCredential({ hosts: ["example.supabase.co"], inject: { apikey: SUPABASE_SECRET }, upstream: (url, init) => world.server.fetch(url, init) }),
  packageContext: undefined,
  packageStorage: () => world.storage.open(),
}));
vi.mock("kody:@tomiwu/telegram/send-message", () => ({ default: async (params: { text: string }) => void world.texts.push(params.text) }));

const json = (body: unknown) => new Response(JSON.stringify(body));
const NAMES: Record<string, unknown> = {
  "/Users/4": { User: { FirstName: "Teacher", LastName: "One" } },
  "/Subjects/3": { Subject: { Name: "Math" } },
  "/HomeWorks/Categories/2": { Category: { Name: "Test" } },
};

const EMPTY_LISTS = ["SchoolTrips", "TeacherFreeDays", "Substitutions", "ParentTeacherConferences", "SchoolFreeDays", "ClassFreeDays"];

/** A fake Librus. The first login request of each of the first `timeouts` logins times out. */
function fakeLibrus(timeouts: number) {
  let portal = 0;
  const hosts: string[] = [];
  const fetchFn = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    hosts.push(url.host);
    if (url.host === "portal.librus.pl") {
      portal += 1;
      if (portal <= timeouts) throw new DOMException("The operation timed out.", "TimeoutError");
      return new Response('<iframe src="https://api.librus.pl/loguj/form"></iframe>');
    }
    if (url.host === "api.librus.pl" && init?.method === "POST") return json({ status: "ok", goTo: "/landing" });
    if (url.host === "api.librus.pl") return new Response("form");
    if (url.pathname === "/landing") return new Response("ok");
    if (url.pathname.endsWith("/Timetables")) return json({ Timetable: {} });
    if (url.pathname.endsWith("/HomeWorks")) {
      const row = { Id: 1, Content: "Unit 3", Date: "2026-01-09", Category: { Id: 2 }, Subject: { Id: 3 }, CreatedBy: { Id: 4 } };
      return json({ HomeWorks: [row] });
    }
    const name = Object.keys(NAMES).find((suffix) => url.pathname.endsWith(suffix));
    if (name) return json(NAMES[name]);
    const list = EMPTY_LISTS.find((field) => url.pathname.endsWith(`/${field}`));
    if (list) return json({ [list === "SchoolTrips" ? "Data" : list]: [] });
    return new Response("<html><body></body></html>");
  };
  return { fetchFn, portalCalls: () => portal, hosts };
}

async function seed(server: FakePostgrest, credentialKey: string): Promise<void> {
  server.seedConfig(exampleConfig());
  const key = await importCredentialKey(credentialKey);
  for (const [name, value] of [["CHILD1_LIBRUS_LOGIN", "login-value"], ["CHILD1_LIBRUS_PASSWORD", "password-value"]] as const) {
    const ciphertext = await encryptCredential(key, FAMILY_ID, name, value);
    await server.fetch("https://example.supabase.co/rest/v1/credentials", {
      method: "POST",
      headers: { apikey: SUPABASE_SECRET, prefer: "return=minimal" },
      body: JSON.stringify([{ family_id: FAMILY_ID, name, ciphertext }]),
    });
  }
  server.requests.length = 0;
}

interface Outcome {
  result: unknown;
  events: string[];
  texts: string[];
  warns: string[];
  storage: FlakyPackageStorage;
  server: FakePostgrest;
  portalCalls: number;
  requests: Record<string, number>;
}

/** Runs the real scheduled entry with a fake Kody, a fake Supabase and a fake Librus. */
async function runScheduled(faults: { storage: { get: number; set: number }; supabase: FakeFault[]; loginTimeouts: number }): Promise<Outcome> {
  const credentialKey = newCredentialKey();
  const server = createFakePostgrest(NOW, SUPABASE_SECRET, "apikey-only");
  await seed(server, credentialKey);
  const config = JSON.stringify({ supabaseUrl: "https://example.supabase.co", familyId: FAMILY_ID, credentialKey });
  const storage = flakyPackageStorage({ "deployment-config": config }, faults.storage);
  Object.assign(world, { server, storage, texts: [] });
  for (const fault of faults.supabase) server.inject(fault);
  const librus = fakeLibrus(faults.loginTimeouts);
  vi.stubGlobal("fetch", librus.fetchFn);
  const logs: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => void logs.push(String(line)));
  const { default: scheduled } = await import("./scheduled.ts");
  const result = await scheduled().catch((error: Error) => ({ error: error.message }));
  log.mockRestore();
  const requests: Record<string, number> = {};
  for (const { method, url } of server.requests) {
    const key = `${method} ${new URL(url).pathname.replace("/rest/v1/", "")}`;
    requests[key] = (requests[key] ?? 0) + 1;
  }
  const warns = logs.filter((line) => line.startsWith("[warn] retry"));
  return { result, events: await journalSummary(server.fetch, SUPABASE_SECRET), texts: world.texts, warns, storage, server, portalCalls: librus.portalCalls(), requests };
}

const FIRST_READ: FakeFault = { method: "GET", status: 503 };
const FIRST_UPSERT: FakeFault = { method: "POST", table: "items", status: 503 };
const FIRST_APPEND_LOST: FakeFault = { method: "POST", table: "journal_events", status: 503, applied: true };

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
  const realSetTimeout = globalThis.setTimeout;
  vi.stubGlobal("setTimeout", (callback: () => void) => realSetTimeout(callback, 0));
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("librus-watch scheduled entry with transient faults", () => {
  it("transient faults: a run with D1 overload and Supabase 503 saves the same Journal events as a run with no fault", async () => {
    const clean = await runScheduled({ storage: { get: 0, set: 0 }, supabase: [], loginTimeouts: 0 });
    expect(clean.result).toEqual({ ok: true, fetches: expect.anything() });
    expect(clean.events.length).toBeGreaterThan(0);
    const faulty = await runScheduled({ storage: { get: 1, set: 1 }, supabase: [FIRST_READ, FIRST_UPSERT, FIRST_APPEND_LOST], loginTimeouts: 0 });
    expect(faulty.result).toEqual({ ok: true, fetches: expect.anything() });
    expect(faulty.events).toEqual(clean.events);
    expect(duplicateEvents(faulty.events)).toEqual([]);
    expect(faulty.texts).toEqual(clean.texts);
    expect(faulty.server.faultsServed()).toBe(3);
    expect(faulty.warns.length).toBeGreaterThanOrEqual(4);
    expect(faulty.warns.join("\n")).not.toMatch(/ghp_|sb_secret|login-value|password-value|\?/);
    recordFaultDemo("librus-watch", {
      faults: "D1 overload on the first get and the first set; HTTP 503 on the first read, the first items upsert, and a lost answer on the first Journal append",
      result: "ok",
      retriesByOperation: retriesByOperation(faulty.warns),
      packageStorageCalls: faulty.storage.calls,
      supabaseRequests: faulty.requests,
      eventsSaved: { faulty: faulty.events.length, clean: clean.events.length, duplicates: duplicateEvents(faulty.events).length },
    });
  });

  it("transient faults: a Librus login timeout on the first attempt gives a full run, with the second login", async () => {
    const clean = await runScheduled({ storage: { get: 0, set: 0 }, supabase: [], loginTimeouts: 0 });
    const faulty = await runScheduled({ storage: { get: 0, set: 0 }, supabase: [], loginTimeouts: 1 });
    expect(faulty.result).toEqual({ ok: true, fetches: expect.anything() });
    expect(faulty.portalCalls).toBe(2);
    expect(faulty.events).toEqual(clean.events);
    expect(faulty.warns.some((line) => line.includes("retry librus login attempt=1/2 error=LibrusTimeoutError"))).toBe(true);
  });

  it("transient faults: two Librus login timeouts fail the run after exactly 2 login attempts", async () => {
    const down = await runScheduled({ storage: { get: 0, set: 0 }, supabase: [], loginTimeouts: 2 });
    expect(down.result).toEqual({ error: expect.stringContaining("timed out") });
    expect(down.portalCalls).toBe(2);
  });

  it("transient faults: a Supabase answer that is not transient (HTTP 400) is not retried and fails the run", async () => {
    const bad = await runScheduled({ storage: { get: 0, set: 0 }, supabase: [{ method: "GET", status: 400 }], loginTimeouts: 0 });
    expect(bad.result).toEqual({ error: expect.stringContaining("400") });
    expect(bad.warns).toEqual([]);
  });
});
