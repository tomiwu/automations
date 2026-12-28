import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeKodyCredential } from "../../../shared/src/kody-fake.test-fixtures.ts";

const FAKE_TOKEN = "123456:FAKE-bot-token";
const SUPABASE_SECRET = "sb_secret_FAKE0123456789";
const KEY = Buffer.from("fake-key-for-tests-only-01234567").toString("base64");
const STORED = JSON.stringify({ supabaseUrl: "https://example.supabase.co", familyId: "family-1", credentialKey: KEY });

const credentialCalls: string[] = [];
const supabaseSeen: Array<{ url: string; apikey: string | null; authorization: string | null }> = [];
const telegramCalls: Array<{ url: string; init: RequestInit }> = [];
const textCalls: Array<Record<string, unknown>> = [];

vi.mock("kody:runtime", () => ({
  credential: async (name: string) => {
    credentialCalls.push(name);
    if (name === "supabase") {
      return fakeKodyCredential({
        hosts: ["example.supabase.co"],
        inject: { apikey: SUPABASE_SECRET },
        upstream: async (url, init) => {
          const headers = new Headers(init?.headers);
          supabaseSeen.push({ url, apikey: headers.get("apikey"), authorization: headers.get("authorization") });
          return new Response("[]");
        },
      });
    }
    return fakeKodyCredential({
      kind: "url",
      hosts: ["api.telegram.org"],
      inject: {},
      baseUrl: `https://api.telegram.org/bot${FAKE_TOKEN}`,
      upstream: async (url, init = {}) => {
        telegramCalls.push({ url, init });
        return new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }));
      },
    });
  },
  packageContext: undefined,
  packageStorage: () => ({ get: async () => STORED, set: async () => undefined }),
}));
vi.mock("kody:@tomiwu/telegram/send-message", () => ({ default: async (params: Record<string, unknown>) => void textCalls.push(params) }));

afterEach(() => {
  credentialCalls.length = 0;
  supabaseSeen.length = 0;
  telegramCalls.length = 0;
  textCalls.length = 0;
});

describe("entryDeps", () => {
  it("opens credential(\"supabase\") one time, and Supabase requests have no apikey or authorization from the code", async () => {
    const { entryDeps } = await import("./common.ts");
    const deps = await entryDeps();
    await deps.storage.keepalive();
    await deps.storage.listPayments("family-1");
    expect(credentialCalls).toEqual(["supabase"]);
    expect(supabaseSeen).toHaveLength(2);
    for (const request of supabaseSeen) {
      expect(request.apikey).toBe(SUPABASE_SECRET);
      expect(request.authorization).toBeNull();
    }
    expect(deps.counter.count()).toEqual({ total: 2, hosts: { "example.supabase.co": 2 } });
  });
});

describe("createTelegramMessenger", () => {
  async function messengerWithCounter() {
    const { createTelegramMessenger } = await import("./common.ts");
    const { countFetches } = await import("@automations/shared");
    const counter = countFetches(async () => new Response(""));
    return { counter, messenger: createTelegramMessenger(counter) };
  }

  it("sends text through the telegram package and does not open telegram-bot", async () => {
    const { messenger, counter } = await messengerWithCounter();
    await messenger.send("1000001", "Example text");
    expect(textCalls).toEqual([{ chatId: "1000001", text: "Example text", secretName: "TELEGRAM_BOT_TOKEN", confirm: true }]);
    expect(credentialCalls).toEqual([]);
    expect(counter.count().total).toBe(0);
  });

  it("uploads a document through the URL credential telegram-bot and counts it for api.telegram.org", async () => {
    const { messenger, counter } = await messengerWithCounter();
    await messenger.sendDocument!("1000001", "sample.pdf", new Uint8Array([1, 2, 3]), "Example caption");
    expect(credentialCalls).toEqual(["telegram-bot"]);
    expect(telegramCalls).toHaveLength(1);
    expect(telegramCalls[0]!.url).toBe(`https://api.telegram.org/bot${FAKE_TOKEN}/sendDocument`);
    expect(new Headers(telegramCalls[0]!.init.headers).get("content-type")).toMatch(/^multipart\/form-data; boundary=/);
    expect(counter.count()).toEqual({ total: 1, hosts: { "api.telegram.org": 1 } });
  });

  it("names the credential only when telegram-bot is not available", async () => {
    const kody = await import("kody:runtime");
    vi.spyOn(kody, "credential").mockRejectedValueOnce(new Error(`denied ${FAKE_TOKEN}`));
    const { messenger } = await messengerWithCounter();
    const error = await messenger.sendDocument!("1", "x.pdf", new Uint8Array([1]), "c").catch((e: Error) => e);
    expect((error as Error).message).toBe("Kody credential telegram-bot is not available.");
    expect(telegramCalls).toHaveLength(0);
  });
});
