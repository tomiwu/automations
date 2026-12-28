import { afterEach, describe, expect, it, vi } from "vitest";

const PUBLIC_KEY = "sb_publishable_FAKE0123456789abcdef";
const KEY = Buffer.from("fake-key-for-tests-only-01234567").toString("base64");
const credentialCalls: string[] = [];
const supabaseCalls: Array<{ url: string; init: RequestInit }> = [];
let stored = "";

vi.mock("kody:runtime", () => ({
  credential: async (name: string) => {
    credentialCalls.push(name);
    if (name !== "supabase") return undefined;
    return {
      name,
      scope: "org",
      kind: "secret",
      hosts: ["example.supabase.co"],
      fetch: async (url: string | URL, init: RequestInit = {}) => {
        supabaseCalls.push({ url: String(url), init });
        return new Response("[]");
      },
      sign: async () => undefined,
      callTool: async () => undefined,
    };
  },
  packageContext: undefined,
  packageStorage: () => ({ get: async () => stored, set: async () => undefined }),
}));
vi.mock("kody:@tomiwu/telegram/send-message", () => ({ default: async () => ({ ok: true }) }));

const config = { supabaseUrl: "https://example.supabase.co", familyId: "family-1", credentialKey: KEY };

afterEach(() => {
  credentialCalls.length = 0;
  supabaseCalls.length = 0;
});

describe("entryDeps", () => {
  it("opens credential(\"supabase\") one time and counts every Supabase fetch in the counter of the run", async () => {
    stored = JSON.stringify({ ...config, supabaseApiKey: PUBLIC_KEY });
    const { entryDeps } = await import("./common.ts");
    const deps = await entryDeps();
    await deps.storage.keepalive();
    await deps.storage.keepalive();
    expect(credentialCalls).toEqual(["supabase"]);
    expect((supabaseCalls[0]!.init.headers as Record<string, string>).apikey).toBe(PUBLIC_KEY);
    expect(deps.counter.count()).toEqual({ total: 2, hosts: { "example.supabase.co": 2 } });
  });

  it("fails with the name of ./set-supabase-api-key when the public key is not stored", async () => {
    stored = JSON.stringify(config);
    const { entryDeps } = await import("./common.ts");
    await expect(entryDeps()).rejects.toThrow("./set-supabase-api-key");
    expect(credentialCalls).toEqual([]);
  });
});
