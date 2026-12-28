import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeKodyCredential } from "../../../shared/src/kody-fake.test-fixtures.ts";

const SUPABASE_SECRET = "sb_secret_FAKE0123456789";
const KEY = Buffer.from("fake-key-for-tests-only-01234567").toString("base64");
const STORED = JSON.stringify({ supabaseUrl: "https://example.supabase.co", familyId: "family-1", credentialKey: KEY });

const credentialCalls: string[] = [];
const seen: Array<{ apikey: string | null; authorization: string | null }> = [];

vi.mock("kody:runtime", () => ({
  credential: async (name: string) => {
    credentialCalls.push(name);
    return fakeKodyCredential({
      hosts: ["example.supabase.co"],
      inject: { apikey: SUPABASE_SECRET },
      upstream: async (_url, init) => {
        const headers = new Headers(init?.headers);
        seen.push({ apikey: headers.get("apikey"), authorization: headers.get("authorization") });
        return new Response("[]");
      },
    });
  },
  packageContext: undefined,
  packageStorage: () => ({ get: async () => STORED, set: async () => undefined }),
}));
vi.mock("kody:@tomiwu/telegram/send-message", () => ({ default: async () => ({ ok: true }) }));

afterEach(() => {
  credentialCalls.length = 0;
  seen.length = 0;
});

describe("entryDeps", () => {
  it("opens credential(\"supabase\") one time, and Supabase requests have no apikey or authorization from the code", async () => {
    const { entryDeps } = await import("./common.ts");
    const deps = await entryDeps();
    await deps.storage.keepalive();
    await deps.storage.listPayments("family-1");
    expect(credentialCalls).toEqual(["supabase"]);
    expect(seen).toEqual([
      { apikey: SUPABASE_SECRET, authorization: null },
      { apikey: SUPABASE_SECRET, authorization: null },
    ]);
    expect(deps.counter.count()).toEqual({ total: 2, hosts: { "example.supabase.co": 2 } });
  });
});
