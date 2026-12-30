import { countFetches, encryptCredential, importCredentialKey, newCredentialKey } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { createSupabaseStorage, createSupabaseCredentialStore } from "./index.ts";
import { createFakePostgrest } from "./fake-postgrest.ts";
import { exampleConfig, FAMILY_ID } from "./fixtures.ts";
import type { NewJournalEvent } from "./storage.ts";

const URL_BASE = "https://project.example.test";
const KEY = "test-key";
const START = new Date("2026-01-07T10:00:00Z");
const CHILD = "00000000-0000-4000-8000-0000000000c1";

function setup() {
  const server = createFakePostgrest(START, KEY);
  const counter = countFetches(server.fetch);
  const logs: string[] = [];
  const delays: number[] = [];
  const storage = createSupabaseStorage({
    url: URL_BASE,
    key: KEY,
    fetch: counter.fetch,
    now: () => START,
    sleep: async (ms) => void delays.push(ms),
    log: (level, message) => void logs.push(`${level} ${message}`),
  });
  return { server, counter, storage, logs, delays };
}

const event = (seq: number, stream = "lesson:example:1", hash = `hash-${seq}`): NewJournalEvent => ({
  familyId: FAMILY_ID,
  childId: CHILD,
  stream,
  seq,
  kind: "lesson",
  day: "2026-01-08",
  eventType: seq === 1 ? "LessonScheduled" : "LessonChanged",
  payload: { seq },
  contentHash: hash,
  source: "librus-watch",
});

const posts = (server: ReturnType<typeof setup>["server"], table: string) =>
  server.requests.filter((request) => request.method === "POST" && request.url.includes(`/${table}`));

describe("transient reads", () => {
  it("retries a GET after HTTP 503, counts each attempt as one fetch and logs one warn line", async () => {
    const { server, counter, storage, logs, delays } = setup();
    server.seedConfig(exampleConfig());
    server.inject({ method: "GET", table: "families", status: 503 });
    const config = await storage.loadConfig(FAMILY_ID);
    expect(config.family.id).toBe(FAMILY_ID);
    expect(counter.count().total).toBe(2);
    expect(delays).toHaveLength(1);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^warn retry supabase GET families attempt=1\/3 error=HTTP 503 wait=\d+ms$/);
  });

  it.each([429, 502, 504])("retries a GET after HTTP %i", async (status) => {
    const { server, storage } = setup();
    server.inject({ method: "GET", status });
    await expect(storage.listPayments(FAMILY_ID)).resolves.toEqual([]);
    expect(server.faultsServed()).toBe(1);
  });

  it("retries a GET after a network error", async () => {
    const { server, storage } = setup();
    server.inject({ method: "GET", kind: "network" });
    await expect(storage.listPayments(FAMILY_ID)).resolves.toEqual([]);
  });

  it("stops after 3 attempts and throws the last error", async () => {
    const { server, counter, storage } = setup();
    server.inject({ method: "GET", times: 5 });
    await expect(storage.listPayments(FAMILY_ID)).rejects.toThrow("Supabase GET payments failed: 503");
    expect(counter.count().total).toBe(3);
  });

  it("does not retry HTTP 400 or HTTP 401", async () => {
    const { server, counter, storage, logs } = setup();
    server.inject({ method: "GET", status: 400 });
    await expect(storage.listPayments(FAMILY_ID)).rejects.toThrow("400");
    server.inject({ method: "GET", status: 401 });
    await expect(storage.listPayments(FAMILY_ID)).rejects.toThrow("401");
    expect(counter.count().total).toBe(2);
    expect(logs).toEqual([]);
  });

  it("does not retry a parse error", async () => {
    const counter = countFetches(async () => new Response("not json", { status: 200 }));
    const storage = createSupabaseStorage({ url: URL_BASE, key: KEY, fetch: counter.fetch, sleep: async () => undefined });
    await expect(storage.listPayments(FAMILY_ID)).rejects.toThrow();
    expect(counter.count().total).toBe(1);
  });

  it("retries the read of the credentials of the Family", async () => {
    const server = createFakePostgrest(START, KEY);
    const key = await importCredentialKey(newCredentialKey());
    const ciphertext = await encryptCredential(key, FAMILY_ID, "CHILD1_LIBRUS_LOGIN", "login-value");
    await server.fetch(`${URL_BASE}/rest/v1/credentials`, {
      method: "POST",
      headers: { apikey: KEY, authorization: `Bearer ${KEY}`, prefer: "return=minimal" },
      body: JSON.stringify([{ family_id: FAMILY_ID, name: "CHILD1_LIBRUS_LOGIN", ciphertext }]),
    });
    const logs: string[] = [];
    const store = createSupabaseCredentialStore({ url: URL_BASE, key: KEY, fetch: server.fetch, sleep: async () => undefined, log: (_level, message) => void logs.push(message) });
    server.inject({ method: "GET", table: "credentials", status: 503 });
    expect(await store.ciphertext(FAMILY_ID, "CHILD1_LIBRUS_LOGIN")).toBe(ciphertext);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("supabase GET credentials");
  });
});

describe("transient writes", () => {
  it("retries an upsert with an on-conflict key and saves each row one time", async () => {
    const { server, storage } = setup();
    server.inject({ method: "POST", table: "items", status: 503 });
    await storage.recordItems(FAMILY_ID, "grades", ["a", "b"]);
    expect(posts(server, "items")).toHaveLength(2);
    expect((await storage.listItems(FAMILY_ID, "grades")).map((item) => item.id)).toEqual(["a", "b"]);
  });

  it("retries an upsert whose answer was lost and does not save a row twice", async () => {
    const { server, storage } = setup();
    server.inject({ method: "POST", table: "items", status: 503, applied: true });
    await storage.recordItems(FAMILY_ID, "grades", ["a", "b"]);
    expect((await storage.listItems(FAMILY_ID, "grades")).map((item) => item.id)).toEqual(["a", "b"]);
  });

  it("does not retry a PATCH, because it is not an upsert", async () => {
    const { server, storage } = setup();
    server.inject({ method: "PATCH", table: "outbox", status: 503 });
    await expect(storage.markDelivered("example-key")).rejects.toThrow("503");
    expect(server.requests.filter((request) => request.method === "PATCH")).toHaveLength(1);
  });

  it("retries the append of Journal events and saves each event one time", async () => {
    const { server, storage } = setup();
    server.inject({ method: "POST", table: "journal_events", status: 503 });
    await storage.appendEvents([event(1), event(2, "lesson:example:2")]);
    const saved = await storage.listEvents(FAMILY_ID);
    expect(saved.map((row) => `${row.stream}#${row.seq}`)).toEqual(["lesson:example:1#1", "lesson:example:2#2"]);
  });

  it("after a lost answer, a retried append reads the stream head and treats the same event as saved", async () => {
    const { server, storage, logs } = setup();
    server.inject({ method: "POST", table: "journal_events", status: 503, applied: true });
    await expect(storage.appendEvents([event(1), event(2, "lesson:example:2")])).resolves.toBe(2);
    expect(await storage.listEvents(FAMILY_ID)).toHaveLength(2);
    expect(posts(server, "journal_events")).toHaveLength(2);
    expect(server.requests.some((request) => request.url.includes("/journal_heads"))).toBe(true);
    expect(logs).toHaveLength(1);
  });

  it("treats a batch with two events of one stream as saved when the head is the last event", async () => {
    const { server, storage } = setup();
    server.inject({ method: "POST", table: "journal_events", status: 504, applied: true });
    await storage.appendEvents([event(1), event(2)]);
    expect((await storage.listEvents(FAMILY_ID)).map((row) => row.seq)).toEqual([1, 2]);
  });

  it("does not hide a conflict of the first attempt", async () => {
    const { server, storage } = setup();
    await storage.appendEvents([event(1)]);
    await expect(storage.appendEvents([event(1)])).rejects.toThrow("409");
    expect(posts(server, "journal_events")).toHaveLength(2);
    expect(server.requests.some((request) => request.url.includes("/journal_heads"))).toBe(false);
  });

  it("does not hide a conflict after a retry when the head has another content hash", async () => {
    const { server, storage } = setup();
    await storage.appendEvents([event(1, "lesson:example:1", "hash-other")]);
    server.inject({ method: "POST", table: "journal_events", status: 503 });
    await expect(storage.appendEvents([event(1)])).rejects.toThrow("409");
    expect(await storage.listEvents(FAMILY_ID)).toHaveLength(1);
  });

  it("does not retry a non-transient answer of an append", async () => {
    const { server, storage } = setup();
    server.inject({ method: "POST", table: "journal_events", status: 400 });
    await expect(storage.appendEvents([event(1)])).rejects.toThrow("400");
    expect(posts(server, "journal_events")).toHaveLength(1);
  });
});
