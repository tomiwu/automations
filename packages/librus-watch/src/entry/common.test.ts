import { afterEach, describe, expect, it, vi } from "vitest";

const PUBLIC_KEY = "sb_publishable_FAKE0123456789abcdef";
const KEY = Buffer.from("fake-key-for-tests-only-01234567").toString("base64");
const credentialCalls: string[] = [];
const supabaseCalls: Array<{ url: string; init: RequestInit }> = [];
const botCalls: Array<{ url: string; init: RequestInit }> = [];
let stored = "";
let botAvailable = true;

/** A fake `KodyCredentialClient`. It holds no value; `fetch` records the call. */
const fakeClient = (name: string, kind: string, host: string, calls: typeof botCalls) => ({
  name,
  scope: "org",
  kind,
  hosts: [host],
  fetch: async (url: string | URL, init: RequestInit = {}) => {
    calls.push({ url: String(url), init });
    return new Response(name === "supabase" ? "[]" : JSON.stringify({ ok: true, result: { message_id: 1 } }));
  },
  sign: async () => undefined,
  callTool: async () => undefined,
});

vi.mock("kody:runtime", () => ({
  credential: async (name: string) => {
    credentialCalls.push(name);
    if (name === "supabase") return fakeClient(name, "secret", "example.supabase.co", supabaseCalls);
    if (name === "telegram-bot" && botAvailable) return fakeClient(name, "url", "api.telegram.org", botCalls);
    return undefined;
  },
  packageContext: undefined,
  packageStorage: () => ({ get: async () => stored, set: async () => undefined }),
}));
const sendMessage = vi.fn(async () => ({ ok: true }));
vi.mock("kody:@tomiwu/telegram/send-message", () => ({ default: sendMessage }));

const config = { supabaseUrl: "https://example.supabase.co", familyId: "family-1", credentialKey: KEY };

afterEach(() => {
  credentialCalls.length = 0;
  supabaseCalls.length = 0;
  botCalls.length = 0;
  botAvailable = true;
  sendMessage.mockClear();
});

describe("entryDeps", () => {
  it("opens credential(\"supabase\") one time and counts every Supabase fetch in the counter of the run", async () => {
    stored = JSON.stringify({ ...config, supabaseApiKey: PUBLIC_KEY });
    const { entryDeps } = await import("./common.ts");
    const deps = await entryDeps();
    await deps.storage.keepalive();
    await deps.storage.keepalive();
    expect(credentialCalls).toEqual(["supabase"]);
    expect(supabaseCalls).toHaveLength(2);
    expect((supabaseCalls[0]!.init.headers as Record<string, string>).apikey).toBe(PUBLIC_KEY);
    expect(Object.keys(supabaseCalls[0]!.init.headers as Record<string, string>)).not.toContain("authorization");
    expect(deps.counter.count()).toEqual({ total: 2, hosts: { "example.supabase.co": 2 } });
  });

  it("fails with the name of ./set-supabase-api-key when the public key is not stored, and opens no credential", async () => {
    stored = JSON.stringify(config);
    const { entryDeps } = await import("./common.ts");
    await expect(entryDeps()).rejects.toThrow("./set-supabase-api-key");
    expect(credentialCalls).toEqual([]);
  });
});

describe("createTelegramMessenger", () => {
  const upload = ["1000001", "sample.pdf", new Uint8Array([1, 2, 3]), "caption"] as const;

  it("uploads a document to /sendDocument through telegram-bot and counts it for api.telegram.org", async () => {
    const { countFetches } = await import("@automations/shared");
    const { createTelegramMessenger } = await import("./common.ts");
    const counter = countFetches(async () => new Response(""));
    await createTelegramMessenger(counter).sendDocument!(...upload);
    expect(credentialCalls).toEqual(["telegram-bot"]);
    expect(botCalls).toHaveLength(1);
    expect(botCalls[0]!.url).toBe("/sendDocument");
    expect(botCalls[0]!.init.method).toBe("POST");
    expect((botCalls[0]!.init.headers as Record<string, string>)["content-type"]).toMatch(/^multipart\/form-data; boundary=librus-watch-/);
    expect(botCalls[0]!.init.body).toBeInstanceOf(Uint8Array);
    expect(counter.count()).toEqual({ total: 1, hosts: { "api.telegram.org": 1 } });
  });

  it("opens no credential for a text, and a missing telegram-bot does not stop the text", async () => {
    const { countFetches } = await import("@automations/shared");
    const { createTelegramMessenger } = await import("./common.ts");
    botAvailable = false;
    const messenger = createTelegramMessenger(countFetches(async () => new Response("")));
    await messenger.send("1000001", "text");
    expect(sendMessage).toHaveBeenCalledWith({ chatId: "1000001", text: "text", secretName: "TELEGRAM_BOT_TOKEN", confirm: true });
    expect(credentialCalls).toEqual([]);
    await expect(messenger.sendDocument!(...upload)).rejects.toThrow("Kody credential telegram-bot is not available.");
  });
});
