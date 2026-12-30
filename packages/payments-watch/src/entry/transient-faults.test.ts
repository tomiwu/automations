import { createFakePostgrest, type FakeFault, type FakePostgrest } from "@automations/librus-data/fake-postgrest";
import { exampleConfig, exampleFee, FAMILY_ID } from "@automations/librus-data/fixtures";
import { newCredentialKey } from "@automations/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fakeKodyCredential } from "../../../shared/src/kody-fake.test-fixtures.ts";
import { duplicateEvents, flakyPackageStorage, journalSummary, recordFaultDemo, retriesByOperation, type FlakyPackageStorage } from "../../../shared/src/transient-fault.test-fixtures.ts";

const SUPABASE_SECRET = "sb_secret_FAKE0123456789";
const NOW = new Date("2026-12-12T08:00:00Z");

const world = vi.hoisted(() => ({
  server: undefined as unknown as { fetch: (input: string, init?: RequestInit) => Promise<Response> },
  storage: undefined as unknown as { open(): { get(key: string): Promise<unknown>; set(key: string, value: string): Promise<unknown> } },
  telegram: [] as string[],
}));

vi.mock("kody:runtime", () => ({
  credential: async () =>
    fakeKodyCredential({ hosts: ["example.supabase.co"], inject: { apikey: SUPABASE_SECRET }, upstream: (url, init) => world.server.fetch(url, init) }),
  packageContext: undefined,
  packageStorage: () => world.storage.open(),
}));
vi.mock("kody:@tomiwu/telegram/send-message", () => ({ default: async (params: { text: string }) => void world.telegram.push(`send|${params.text}`) }));
vi.mock("kody:@tomiwu/telegram/request", () => ({
  default: async (params: { method: string; params: { chat_id: string } }) => void world.telegram.push(`${params.method}|${params.params.chat_id}`),
}));

interface Outcome {
  result: unknown;
  events: string[];
  telegram: string[];
  warns: string[];
  storage: FlakyPackageStorage;
  server: FakePostgrest;
  requests: Record<string, number>;
}

/** Runs the real scheduled entry with a fake Kody and a fake Supabase that holds one Fee. */
async function runScheduled(faults: { storage: { get: number; set: number }; supabase: FakeFault[] }): Promise<Outcome> {
  const credentialKey = newCredentialKey();
  const server = createFakePostgrest(NOW, SUPABASE_SECRET, "apikey-only");
  server.seedConfig(exampleConfig());
  server.seedFee(exampleFee({ amounts: { "2026-12": 15050 } }));
  const config = JSON.stringify({ supabaseUrl: "https://example.supabase.co", familyId: FAMILY_ID, credentialKey, remindersEnabled: true });
  const storage = flakyPackageStorage({ "deployment-config": config }, faults.storage);
  Object.assign(world, { server, storage, telegram: [] });
  for (const fault of faults.supabase) server.inject(fault);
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
  return { result, events: await journalSummary(server.fetch, SUPABASE_SECRET), telegram: world.telegram, warns, storage, server, requests };
}

const FIRST_READ: FakeFault = { method: "GET", status: 503 };
const FIRST_UPSERT: FakeFault = { method: "POST", table: "payments", status: 503, applied: true };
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

describe("payments-watch scheduled entry with transient faults", () => {
  it("transient faults: a run with D1 overload and Supabase 503 saves the same Journal events as a run with no fault", async () => {
    const clean = await runScheduled({ storage: { get: 0, set: 0 }, supabase: [] });
    expect(clean.result).toEqual({ ok: true });
    expect(clean.events.length).toBeGreaterThan(0);
    const faulty = await runScheduled({ storage: { get: 1, set: 1 }, supabase: [FIRST_READ, FIRST_UPSERT, FIRST_APPEND_LOST] });
    expect(faulty.result).toEqual({ ok: true });
    expect(faulty.events).toEqual(clean.events);
    expect(duplicateEvents(faulty.events)).toEqual([]);
    expect(faulty.telegram).toEqual(clean.telegram);
    expect(faulty.server.faultsServed()).toBe(3);
    expect(faulty.warns.length).toBeGreaterThanOrEqual(4);
    expect(faulty.warns.join("\n")).not.toMatch(/sb_secret|\?/);
    recordFaultDemo("payments-watch", {
      faults: "D1 overload on the first get and the first set; HTTP 503 on the first read, a lost answer on the first payments upsert and on the first Journal append",
      result: "ok",
      retriesByOperation: retriesByOperation(faulty.warns),
      packageStorageCalls: faulty.storage.calls,
      supabaseRequests: faulty.requests,
      eventsSaved: { faulty: faulty.events.length, clean: clean.events.length, duplicates: duplicateEvents(faulty.events).length },
    });
  });

  it("transient faults: D1 overload on the outcome write of the run does not fail the run", async () => {
    const faulty = await runScheduled({ storage: { get: 1, set: 2 }, supabase: [] });
    expect(faulty.result).toEqual({ ok: true });
    expect(faulty.storage.calls.set).toBeGreaterThanOrEqual(3);
  });

  it("transient faults: an HTTP 400 of Supabase is not retried and fails the run", async () => {
    const bad = await runScheduled({ storage: { get: 0, set: 0 }, supabase: [{ method: "GET", status: 400 }] });
    expect(bad.result).toEqual({ error: expect.stringContaining("400") });
    expect(bad.warns).toEqual([]);
  });
});
