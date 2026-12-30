import { createFakePostgrest, type FakeFault, type FakePostgrest } from "@automations/librus-data/fake-postgrest";
import { encryptCredential, importCredentialKey, newCredentialKey } from "@automations/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeKodyCredential } from "../../../shared/src/kody-fake.test-fixtures.ts";
import { duplicateEvents, flakyPackageStorage, journalSummary, recordFaultDemo, requestCounts, retriesByOperation, type FlakyPackageStorage } from "../../../shared/src/transient-fault.test-fixtures.ts";
import { FAMILY_ID, SECRETS, danceActivity, eduskyAccount, testConfig } from "../test-fixtures.ts";

const SUPABASE_SECRET = "sb_secret_FAKE0123456789";
const NOW = new Date("2026-10-20T08:00:00Z");
const ORIGIN = eduskyAccount.origin;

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

const calendarItem = (day: string, extra: Record<string, unknown> = {}) => ({
  start: `${day}T16:00`,
  end: `${day}T16:45`,
  courseGroup: "Group Blue / Example School",
  titleRoom: "Room 5",
  cancel: 0,
  idActivityShifted: null,
  dateBeforeShifted: "",
  ...extra,
});

const ANSWERS: Record<string, unknown> = {
  "/core/web/external/baseconfig": { OAuth2: { clientId: "cid", accessTokenUri: `${ORIGIN}/core/web/oauth/v2/token` } },
  "/core/web/oauth/v2/token": { access_token: "tok" },
  "/core/web/api/common/users/auth": { id_userdata: 7 },
  "/core/web/api/ext/calendaritemslist": [calendarItem("2026-10-21"), calendarItem("2026-10-26", { cancel: 1 })],
};

/** A fake Edusky organizer. Any other path gives HTTP 404. */
function fakeEdusky() {
  const paths: string[] = [];
  const fetchFn = async (input: string): Promise<Response> => {
    const url = new URL(input);
    paths.push(url.pathname);
    const answer = ANSWERS[url.pathname];
    if (answer === undefined) return new Response("missing", { status: 404 });
    return new Response(typeof answer === "string" ? answer : JSON.stringify(answer));
  };
  return { fetchFn, paths };
}

async function seed(server: FakePostgrest, credentialKey: string): Promise<void> {
  const config = testConfig();
  config.accounts = [eduskyAccount];
  config.activities = [danceActivity];
  server.seedConfig(config);
  const key = await importCredentialKey(credentialKey);
  for (const name of [eduskyAccount.login_secret, eduskyAccount.password_secret, "EDUSKY_CLIENT_SECRET"]) {
    const ciphertext = await encryptCredential(key, FAMILY_ID, name, SECRETS[name as keyof typeof SECRETS]);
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
  requests: Record<string, number>;
}

/** Runs the real scheduled entry with a fake Kody, a fake Supabase and a fake Edusky organizer. */
async function runScheduled(faults: { storage: { get: number; set: number }; supabase: FakeFault[] }): Promise<Outcome> {
  const credentialKey = newCredentialKey();
  const server = createFakePostgrest(NOW, SUPABASE_SECRET, "apikey-only");
  await seed(server, credentialKey);
  const config = JSON.stringify({ supabaseUrl: "https://example.supabase.co", familyId: FAMILY_ID, credentialKey });
  const storage = flakyPackageStorage({ "deployment-config": config }, faults.storage);
  Object.assign(world, { server, storage, texts: [] });
  for (const fault of faults.supabase) server.inject(fault);
  vi.stubGlobal("fetch", fakeEdusky().fetchFn);
  const logs: string[] = [];
  const log = vi.spyOn(console, "log").mockImplementation((line: unknown) => void logs.push(String(line)));
  const { default: scheduled } = await import("./scheduled.ts");
  const result = await scheduled().catch((error: Error) => ({ error: error.message }));
  log.mockRestore();
  const warns = logs.filter((line) => line.startsWith("[warn] retry"));
  return { result, events: await journalSummary(server.fetch, SUPABASE_SECRET), texts: world.texts, warns, storage, server, requests: requestCounts(server.requests) };
}

/** The fake Edusky serves the Sessions and no ledger (HTTP 404), so every run reports the failed Edusky ledger. */
const LEDGER_404 = { ok: false, partialFailures: [{ part: "ledger", service: "edusky", outcome: "error" }] };

const FIRST_READ: FakeFault = { method: "GET", status: 503 };
const FIRST_UPSERT: FakeFault = { method: "POST", table: "items", status: 503, applied: true };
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

describe("activities-watch scheduled entry with transient faults", () => {
  it("transient faults: a run with D1 overload and Supabase 503 saves the same Journal events as a run with no fault", async () => {
    const clean = await runScheduled({ storage: { get: 0, set: 0 }, supabase: [] });
    expect(clean.result).toEqual(LEDGER_404);
    expect(clean.events.length).toBeGreaterThan(0);
    const faulty = await runScheduled({ storage: { get: 1, set: 1 }, supabase: [FIRST_READ, FIRST_UPSERT, FIRST_APPEND_LOST] });
    expect(faulty.result).toEqual(LEDGER_404);
    expect(faulty.events).toEqual(clean.events);
    expect(duplicateEvents(faulty.events)).toEqual([]);
    expect(faulty.texts).toEqual(clean.texts);
    expect(faulty.server.faultsServed()).toBe(3);
    expect(faulty.warns.length).toBeGreaterThanOrEqual(4);
    expect(faulty.warns.join("\n")).not.toMatch(/sb_secret|login-two|password&two|client-secret|\?/);
    recordFaultDemo("activities-watch", {
      faults: "D1 overload on the first get and the first set; HTTP 503 on the first read, a lost answer on the first items upsert and on the first Journal append",
      result: "ok for the Sessions; the fake Edusky serves no ledger, so the result lists one failed Edusky ledger",
      retriesByOperation: retriesByOperation(faulty.warns),
      packageStorageCalls: faulty.storage.calls,
      supabaseRequests: faulty.requests,
      eventsSaved: { faulty: faulty.events.length, clean: clean.events.length, duplicates: duplicateEvents(faulty.events).length },
    });
  });

  it("transient faults: an HTTP 429 or a network error of Supabase is retried too", async () => {
    const clean = await runScheduled({ storage: { get: 0, set: 0 }, supabase: [] });
    const faulty = await runScheduled({ storage: { get: 0, set: 0 }, supabase: [{ method: "GET", status: 429 }, { method: "POST", table: "outbox", kind: "network" }] });
    expect(faulty.result).toEqual(LEDGER_404);
    expect(faulty.events).toEqual(clean.events);
    expect(faulty.warns.some((line) => line.includes("error=HTTP 429"))).toBe(true);
  });

  it("transient faults: an HTTP 400 of Supabase is not retried and fails the run", async () => {
    const bad = await runScheduled({ storage: { get: 0, set: 0 }, supabase: [{ method: "GET", status: 400 }] });
    expect(bad.result).toEqual({ error: expect.stringContaining("400") });
    expect(bad.warns).toEqual([]);
  });
});
