import { describe, expect, it, vi } from "vitest";
import { publicApiKeyOf, setSupabaseApiKey } from "./supabase-api-key.ts";

const KEY = Buffer.from("fake-key-for-tests-only-01234567").toString("base64");
const PUBLIC_KEY = "sb_publishable_FAKE0123456789abcdef";
const STORED = `{"supabaseUrl":"https://example.supabase.co","familyId":"family-1","credentialKey":"${KEY}","fetchReserve":100,"paymentPhotos":true}`;

function fakeStorage(initial?: unknown) {
  const data = new Map<string, unknown>();
  if (initial !== undefined) data.set("deployment-config", initial);
  const storage = {
    data,
    sets: 0,
    get: async (key: string) => data.get(key),
    set: async (key: string, value: string) => {
      storage.sets += 1;
      data.set(key, value);
    },
  };
  return storage;
}

const jwt = (role: string) => `${btoa('{"alg":"HS256"}')}.${btoa(JSON.stringify({ role })).replace(/=+$/, "")}.FAKE_SIGNATURE_0123456789`;

describe("publicApiKeyOf", () => {
  it("accepts a publishable key and an anon JWT", () => {
    expect(publicApiKeyOf(PUBLIC_KEY)).toBe(PUBLIC_KEY);
    expect(publicApiKeyOf(jwt("anon"))).toBe(jwt("anon"));
  });

  it.each([
    ["a secret key", "sb_secret_FAKE0123456789abcdef"],
    ["a service_role JWT", jwt("service_role")],
    ["an automations_watcher JWT", jwt("automations_watcher")],
    ["a JWT with no role", `${btoa("{}")}.${btoa("{}")}.FAKE_SIGNATURE_0123456789`],
    ["a JWT with a bad payload", "aaaaaaaaaa.!!!!!!!!!!.bbbbbbbbbb"],
    ["an empty text", ""],
    ["a number", 5],
    ["a short publishable key", "sb_publishable_short"],
  ])("rejects %s and does not repeat the value", (_name, value) => {
    expect(() => publicApiKeyOf(value)).toThrow("supabaseApiKey must be the public key");
    try {
      publicApiKeyOf(value);
    } catch (error) {
      if (typeof value === "string" && value !== "") expect((error as Error).message).not.toContain(value);
    }
  });
});

describe("setSupabaseApiKey", () => {
  it("changes only that field and keeps the other bytes", async () => {
    const storage = fakeStorage(STORED);
    expect(await setSupabaseApiKey(storage, { supabaseApiKey: PUBLIC_KEY })).toEqual({ supabaseApiKey: "set" });
    expect(storage.data.get("deployment-config")).toBe(`${STORED.slice(0, -1)},"supabaseApiKey":"${PUBLIC_KEY}"}`);
  });

  it("replaces a stored key in place", async () => {
    const before = STORED.replace('"fetchReserve"', `"supabaseApiKey":"sb_publishable_FAKEOLD0123456789abcd","fetchReserve"`);
    const storage = fakeStorage(before);
    await setSupabaseApiKey(storage, { supabaseApiKey: PUBLIC_KEY });
    expect(storage.data.get("deployment-config")).toBe(before.replace("sb_publishable_FAKEOLD0123456789abcd", PUBLIC_KEY));
  });

  it("keeps a credential key that the normal validation would reject, and accepts an object from the storage", async () => {
    const storage = fakeStorage({ ...JSON.parse(STORED), credentialKey: "odd" });
    await setSupabaseApiKey(storage, { supabaseApiKey: PUBLIC_KEY });
    expect(JSON.parse(storage.data.get("deployment-config") as string).credentialKey).toBe("odd");
  });

  it.each([
    ["an unknown key", { supabaseApiKey: PUBLIC_KEY, paymentPhotos: false }],
    ["the credential key", { supabaseApiKey: PUBLIC_KEY, credentialKey: KEY }],
    ["a missing key", {}],
    ["a secret key", { supabaseApiKey: "sb_secret_FAKE0123456789abcdef" }],
    ["a service_role JWT", { supabaseApiKey: jwt("service_role") }],
    ["a null input", null],
    ["an array input", [PUBLIC_KEY]],
    ["no input", undefined],
  ])("rejects %s and writes nothing", async (_name, input) => {
    const storage = fakeStorage(STORED);
    await expect(setSupabaseApiKey(storage, input)).rejects.toThrow();
    expect(storage.sets).toBe(0);
  });

  it.each([undefined, null, ""])("fails and writes nothing when the config is %j", async (initial) => {
    const storage = fakeStorage(initial);
    await expect(setSupabaseApiKey(storage, { supabaseApiKey: PUBLIC_KEY })).rejects.toThrow(/not set/);
    expect(storage.sets).toBe(0);
  });

  it("fails and writes nothing when the stored config is not an object", async () => {
    for (const bad of ["not json", "[1]", "null", "42"]) {
      const storage = fakeStorage(bad);
      await expect(setSupabaseApiKey(storage, { supabaseApiKey: PUBLIC_KEY })).rejects.toThrow(/stored deployment config/);
      expect(storage.sets).toBe(0);
    }
  });

  it("does not put a key in an error or a log", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn")];
    const texts: string[] = [];
    const bad = "sb_secret_FAKE0123456789abcdef";
    await setSupabaseApiKey(fakeStorage(STORED), { supabaseApiKey: bad }).catch((e: Error) => texts.push(e.message));
    await setSupabaseApiKey(fakeStorage("{" + KEY), { supabaseApiKey: PUBLIC_KEY }).catch((e: Error) => texts.push(e.message));
    texts.push(...logs.flatMap((spy) => spy.mock.calls.map((call) => call.join(" "))));
    expect(texts.length).toBeGreaterThan(1);
    for (const text of texts) {
      expect(text).not.toContain(bad);
      expect(text).not.toContain(KEY);
    }
    vi.restoreAllMocks();
  });
});
