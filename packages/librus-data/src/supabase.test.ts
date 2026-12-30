import { describe, expect, it } from "vitest";
import { runStorageContract } from "./contract.ts";
import { createFakePostgrest } from "./fake-postgrest.ts";
import { exampleConfig, FAMILY_ID } from "./fixtures.ts";
import { createSupabaseStorage, supabaseStorageFromRuntime } from "./supabase.ts";
import { fakeRuntime } from "@automations/shared";
import { fakeKodyCredential, SUPABASE_AUTH_HEADERS } from "../../shared/src/kody-fake.test-fixtures.ts";

const URL_BASE = "https://project.example.test";
const KEY = "test-key";
const START = new Date("2025-01-01T00:00:00Z");

function setup() {
  const server = createFakePostgrest(START, KEY);
  let current = START;
  const storage = createSupabaseStorage({ url: URL_BASE, key: KEY, fetch: server.fetch, now: () => current });
  const advanceDays = async (days: number): Promise<void> => {
    server.advanceDays(days);
    current = new Date(current.getTime() + days * 86_400_000);
  };
  return { server, storage, advanceDays };
}

runStorageContract("supabase (fake PostgREST)", async () => {
  const { server, storage, advanceDays } = setup();
  return { storage, advanceDays, seedConfig: async (config) => server.seedConfig(config), seedFee: async (fee) => server.seedFee(fee) };
});

describe("day bounds", () => {
  it("sends `before` as day=lt", async () => {
    const { server, storage } = setup();
    await storage.listHeads(FAMILY_ID, { from: "2026-11-01", before: "2026-12-01" });
    const url = server.requests.at(-1)?.url ?? "";
    expect(url).toContain("day=gte.2026-11-01");
    expect(url).toContain("day=lt.2026-12-01");
    expect(url).not.toContain("day=lte.");
  });

  it("sends includeNoDay as one or=(and(bounds),day.is.null) parameter in one request", async () => {
    const { server, storage } = setup();
    const before = server.requests.length;
    await storage.listHeads(FAMILY_ID, { from: "2026-11-01", before: "2026-12-01", includeNoDay: true });
    expect(server.requests.length - before).toBe(1);
    const url = decodeURIComponent(server.requests.at(-1)?.url ?? "");
    expect(url).toContain("or=(and(day.gte.2026-11-01,day.lt.2026-12-01),day.is.null)");
    expect(url).not.toContain("day=gte.");
  });

  it("answers 400 for a day that does not exist, like Postgres", async () => {
    const { storage } = setup();
    for (const day of ["2026-11-31", "2027-02-29", "2028-02-30"]) {
      await expect(storage.listHeads(FAMILY_ID, { to: day })).rejects.toThrow("400");
    }
    await expect(storage.listHeads(FAMILY_ID, { to: "2028-02-29" })).resolves.toEqual([]);
  });
});

describe("Journal requests", () => {
  const row = (index: number) => journalSample(1, `s${index}`);
  const journalRequests = (server: ReturnType<typeof setup>["server"]) =>
    server.requests.filter((request) => request.url.includes("/journal_events"));

  it("sends 250 events in 3 requests with return=minimal and no duplicate resolution", async () => {
    const { server, storage } = setup();
    await storage.appendEvents(Array.from({ length: 250 }, (_, index) => row(index)));
    const posts = journalRequests(server);
    expect(posts.map((request) => request.method)).toEqual(["POST", "POST", "POST"]);
    expect(posts[0]?.headers.get("prefer")).toBe("return=minimal");
  });

  it("splits the stream filter of heads into requests of at most 100 streams", async () => {
    const { server, storage } = setup();
    const streams = Array.from({ length: 250 }, (_, index) => `s${index}`);
    await storage.listHeads(FAMILY_ID, { streams });
    expect(server.requests.filter((request) => request.url.includes("/journal_heads")).length).toBe(3);
  });

  it("never sends PATCH or DELETE to journal_events", async () => {
    const { server, storage, advanceDays } = setup();
    await runContractSample(storage, advanceDays);
    expect(server.requests.some((request) => request.url.includes("journal_events"))).toBe(true);
    const changing = server.requests.filter((request) => ["PATCH", "DELETE"].includes(request.method));
    expect(changing.some((request) => request.url.includes("journal_events"))).toBe(false);
  });
});

async function runContractSample(storage: ReturnType<typeof setup>["storage"], advanceDays: (days: number) => Promise<void>) {
  await storage.appendEvents([{ ...journalSample(1), day: "2025-01-10" }]);
  await storage.appendEvents([journalSample(2)]);
  await advanceDays(40);
  await storage.listEvents(FAMILY_ID, { from: "2025-01-01" });
  await storage.listHeads(FAMILY_ID);
}

const journalSample = (seq: number, stream = "s") => ({
  familyId: FAMILY_ID,
  childId: "00000000-0000-4000-8000-0000000000c1",
  stream,
  seq,
  kind: "lesson" as const,
  day: null,
  eventType: "LessonScheduled",
  payload: {},
  contentHash: "h",
  source: "librus-watch",
});

describe("createSupabaseStorage", () => {
  it("sends the key and a trimmed base URL", async () => {
    const server = createFakePostgrest(START, KEY);
    const storage = createSupabaseStorage({ url: `${URL_BASE}/`, key: KEY, fetch: server.fetch });
    await storage.knownItemIds(FAMILY_ID, "librus");
    expect(server.requests[0]?.url.startsWith(`${URL_BASE}/rest/v1/items?`)).toBe(true);
    expect(server.requests[0]?.headers.get("apikey")).toBe(KEY);
  });

  it("does not send a request for an empty list of IDs", async () => {
    const { server, storage } = setup();
    expect(await storage.recordItems(FAMILY_ID, "librus", [])).toBe(0);
    expect(server.requests.length).toBe(0);
  });

  it("counts a repeated ID in one call once", async () => {
    const { storage } = setup();
    expect(await storage.recordItems(FAMILY_ID, "librus", ["a", "a"])).toBe(1);
  });

  it("encodes special characters in the filters", async () => {
    const { server, storage } = setup();
    await storage.markDelivered("a&b=c");
    expect(server.requests[0]?.url).toContain("key=eq.a%26b%3Dc");
  });

  it("throws a clear error when the key is wrong", async () => {
    const server = createFakePostgrest(START, KEY);
    const storage = createSupabaseStorage({ url: URL_BASE, key: "other", fetch: server.fetch });
    await expect(storage.knownItemIds(FAMILY_ID, "librus")).rejects.toThrow("Supabase GET items failed: 401");
  });

  it("fails to load the config of an unknown Family", async () => {
    await expect(setup().storage.loadConfig(FAMILY_ID)).rejects.toThrow("no config");
  });

  it("keeps the time of an Activity as HH:MM", async () => {
    const { server, storage } = setup();
    const config = exampleConfig();
    config.activities.push({
      id: "00000000-0000-4000-8000-0000000000d1",
      family_id: FAMILY_ID,
      child_id: config.children[0]?.id ?? "",
      account_id: config.accounts[0]?.id ?? "",
      name: "Example Class",
      weekday: 2,
      start_time: "16:30",
      end_time: "17:15",
      place: null,
      enabled: true,
    });
    server.seedConfig(config);
    expect(await storage.loadConfig(FAMILY_ID)).toEqual(config);
  });

  it("runs the keepalive read", async () => {
    const { server, storage } = setup();
    await storage.keepalive();
    expect(server.requests[0]?.method).toBe("GET");
    expect(server.requests[0]?.url).toContain("limit=1");
  });
});

describe("batched requests", () => {
  it("loads the whole config in one request", async () => {
    const { server, storage } = setup();
    server.seedConfig(exampleConfig());
    await storage.loadConfig(FAMILY_ID);
    expect(server.requests).toHaveLength(1);
  });

  it("enqueues many entries in one request and skips the known keys", async () => {
    const { server, storage } = setup();
    const entry = (key: string) => ({ key, familyId: FAMILY_ID, chatId: "1000001", text: "Hello" });
    expect(await storage.enqueueNotifications([entry("a"), entry("a"), entry("b")])).toBe(2);
    expect(await storage.enqueueNotifications([entry("a"), entry("c")])).toBe(1);
    expect(await storage.enqueueNotifications([])).toBe(0);
    expect(server.requests).toHaveLength(2);
  });

  it("marks many entries delivered in one request, also keys with special characters", async () => {
    const { server, storage } = setup();
    const entry = (key: string) => ({ key, familyId: FAMILY_ID, chatId: "1000001", text: "Hello" });
    await storage.enqueueNotifications([entry("a,b"), entry('q"x'), entry("c")]);
    server.requests.length = 0;
    await storage.markDeliveredMany(["a,b", 'q"x']);
    await storage.markDeliveredMany([]);
    expect(server.requests).toHaveLength(1);
    expect((await storage.pendingNotifications(FAMILY_ID)).map((item) => item.key)).toEqual(["c"]);
  });
});

describe("loadConfig as keepalive", () => {
  it("starts with a read of the families table, so each Watcher run is a keepalive read", async () => {
    const { server, storage } = setup();
    server.seedConfig(exampleConfig());
    await storage.loadConfig(FAMILY_ID);
    expect(server.requests[0]?.method).toBe("GET");
    expect(server.requests[0]?.url).toContain("/families?");
  });
});

describe("supabaseStorageFromRuntime", () => {
  it("reads SUPABASE_URL and SUPABASE_KEY from the secrets", async () => {
    const server = createFakePostgrest(START, KEY);
    const runtime = fakeRuntime({ secrets: { SUPABASE_URL: URL_BASE, SUPABASE_KEY: KEY }, respond: (input, init) => server.fetch(input, init) });
    const storage = await supabaseStorageFromRuntime(runtime);
    await storage.keepalive();
    expect(server.requests.length).toBe(1);
  });
});

describe("attachments in Supabase Storage", () => {
  function storageWith(answer: (url: string, init: RequestInit) => Response) {
    const calls: { url: string; init: RequestInit }[] = [];
    const fetchFn = async (url: string, init: RequestInit = {}) => {
      calls.push({ url, init });
      return answer(url, init);
    };
    return { calls, storage: createSupabaseStorage({ url: URL_BASE, key: KEY, fetch: fetchFn }) };
  }
  const path = `${FAMILY_ID}/m1/a1`;

  it("uploads the bytes to the private bucket without upsert", async () => {
    const { calls, storage } = storageWith(() => new Response("{}", { status: 200 }));
    await storage.putAttachment(path, new Uint8Array([1, 2, 3]), "application/pdf");
    expect(calls[0]?.url).toBe(`${URL_BASE}/storage/v1/object/librus-attachments/${path}`);
    expect(calls[0]?.init.method).toBe("POST");
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers["x-upsert"]).toBeUndefined();
    expect(headers["content-type"]).toBe("application/pdf");
    expect([...(calls[0]?.init.body as Uint8Array)]).toEqual([1, 2, 3]);
  });

  it("keeps a file that an earlier run stored (409 or 400 with statusCode 409)", async () => {
    await storageWith(() => new Response("{}", { status: 409 })).storage.putAttachment(path, new Uint8Array([1]), "application/pdf");
    await storageWith(() => new Response(JSON.stringify({ statusCode: "409", error: "Duplicate" }), { status: 400 })).storage.putAttachment(
      path,
      new Uint8Array([1]),
      "application/pdf",
    );
  });

  it("rejects any other upload error with the status only", async () => {
    await expect(storageWith(() => new Response("{}", { status: 403 })).storage.putAttachment(path, new Uint8Array([1]), "application/pdf")).rejects.toThrow(
      "Supabase attachment upload failed: 403",
    );
    await expect(
      storageWith(() => new Response(JSON.stringify({ statusCode: "403" }), { status: 400 })).storage.putAttachment(path, new Uint8Array([1]), "application/pdf"),
    ).rejects.toThrow("400");
  });

  it("reads the bytes back", async () => {
    const { storage } = storageWith(() => new Response(new Uint8Array([7, 8])));
    expect([...(await storage.getAttachment(path))]).toEqual([7, 8]);
  });
});

describe("Kody mode ({ url, fetch } without a key)", () => {
  const SECRET = "sb_secret_FAKE0123456789";

  function kodySetup() {
    const server = createFakePostgrest(START, SECRET, "apikey-only");
    const credential = fakeKodyCredential({ hosts: ["project.example.test"], inject: { apikey: SECRET }, upstream: server.fetch });
    let current = START;
    const storage = createSupabaseStorage({ url: URL_BASE, fetch: credential.fetch, now: () => current });
    const advanceDays = async (days: number): Promise<void> => {
      server.advanceDays(days);
      current = new Date(current.getTime() + days * 86_400_000);
    };
    return { server, credential, storage, advanceDays };
  }

  runStorageContract("supabase in Kody mode (fake PostgREST, fake credential client)", async () => {
    const { server, storage, advanceDays } = kodySetup();
    return { storage, advanceDays, seedConfig: async (config) => server.seedConfig(config), seedFee: async (fee) => server.seedFee(fee) };
  });

  it("sets no apikey and no authorization header on /rest/v1 requests, and the upstream gets apikey only", async () => {
    const { server, credential, storage } = kodySetup();
    await storage.keepalive();
    await storage.listPayments(FAMILY_ID);
    expect(credential.codeHeaders.length).toBeGreaterThan(1);
    for (const names of credential.codeHeaders) for (const forbidden of SUPABASE_AUTH_HEADERS) expect(names).not.toContain(forbidden);
    for (const request of server.requests) {
      expect(request.headers.get("apikey")).toBe(SECRET);
      expect(request.headers.has("authorization")).toBe(false);
    }
  });

  it("sets no apikey and no authorization header on /storage/v1 requests, and the upstream gets apikey only", async () => {
    const received: { url: string; headers: Headers }[] = [];
    const upstream = async (url: string, init: RequestInit = {}) => {
      received.push({ url, headers: new Headers(init.headers) });
      return new Response(new Uint8Array([7]));
    };
    const credential = fakeKodyCredential({ hosts: ["project.example.test"], inject: { apikey: SECRET }, upstream });
    const storage = createSupabaseStorage({ url: URL_BASE, fetch: credential.fetch });
    await storage.putAttachment("f/m/a", new Uint8Array([1]), "application/pdf");
    await storage.getAttachment("f/m/a");
    expect(received.map((r) => r.url)).toEqual(Array(2).fill(`${URL_BASE}/storage/v1/object/librus-attachments/f/m/a`));
    for (const names of credential.codeHeaders) for (const forbidden of SUPABASE_AUTH_HEADERS) expect(names).not.toContain(forbidden);
    for (const request of received) {
      expect(request.headers.get("apikey")).toBe(SECRET);
      expect(request.headers.has("authorization")).toBe(false);
    }
    expect(received[0]?.headers.get("content-type")).toBe("application/pdf");
  });

  it("the fake upstream refuses a code-supplied authorization header (a secret key in Bearer fails)", async () => {
    const server = createFakePostgrest(START, SECRET, "apikey-only");
    const credential = fakeKodyCredential({ hosts: ["project.example.test"], inject: { apikey: SECRET }, upstream: server.fetch });
    const response = await credential.fetch(`${URL_BASE}/rest/v1/families`, { headers: { Authorization: `Bearer ${SECRET}` } });
    expect(response.status).toBe(401);
  });
});

describe("key mode ({ url, key, fetch })", () => {
  it("sends apikey and authorization: Bearer on /rest/v1 and /storage/v1 requests", async () => {
    const seen: Headers[] = [];
    const fetchFn = async (_url: string, init: RequestInit = {}) => {
      seen.push(new Headers(init.headers));
      return new Response("[]");
    };
    const storage = createSupabaseStorage({ url: URL_BASE, key: KEY, fetch: fetchFn });
    await storage.keepalive();
    await storage.putAttachment("p", new Uint8Array([1]), "text/plain");
    await storage.getAttachment("p").catch(() => undefined);
    expect(seen).toHaveLength(3);
    for (const headers of seen) {
      expect(headers.get("apikey")).toBe(KEY);
      expect(headers.get("authorization")).toBe(`Bearer ${KEY}`);
    }
  });
});
