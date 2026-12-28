import { afterEach, describe, expect, it, vi } from "vitest";
import { fakeKodyCredential } from "../../../shared/src/kody-fake.test-fixtures.ts";

const FAKE_TOKEN = "123456:FAKE-bot-token";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x0d, 0x0a, 0x80]);

const requestCalls: Array<Record<string, unknown>> = [];

const KEY = Buffer.from("fake-key-for-tests-only-01234567").toString("base64");
const STORED = JSON.stringify({ supabaseUrl: "https://example.supabase.co", familyId: "family-1", credentialKey: KEY });

const SUPABASE_SECRET = "sb_secret_FAKE0123456789";
const credentialCalls: string[] = [];
const supabaseSeen: Array<{ url: string; apikey: string | null; authorization: string | null; codeHeaders: string[] }> = [];

/** The Kody credential clients: `supabase` (Key, injects apikey) and `telegram-bot` (URL, adds the path to the stored URL). */
function fakeClient(name: string) {
  const upstream = (url: string, init?: RequestInit) => globalThis.fetch(url, init);
  if (name === "supabase") {
    return fakeKodyCredential({
      hosts: ["example.supabase.co"],
      inject: { apikey: SUPABASE_SECRET },
      upstream: async (url, init) => {
        const headers = new Headers(init?.headers);
        supabaseSeen.push({ url, apikey: headers.get("apikey"), authorization: headers.get("authorization"), codeHeaders: [] });
        return new Response("[]");
      },
    });
  }
  if (name === "telegram-bot") {
    return fakeKodyCredential({ kind: "url", hosts: ["api.telegram.org"], inject: {}, baseUrl: `https://api.telegram.org/bot${FAKE_TOKEN}`, upstream });
  }
  throw new Error(`no credential ${name}`);
}

vi.mock("kody:runtime", async () => ({
  credential: async (name: string) => {
    credentialCalls.push(name);
    return fakeClient(name);
  },
  packageContext: undefined,
  packageStorage: () => ({ get: async () => STORED, set: async () => undefined }),
}));
vi.mock("kody:@tomiwu/telegram/send-message", () => ({ default: async () => ({ ok: true, messageId: null }) }));
vi.mock("kody:@tomiwu/telegram/request", () => ({
  default: async (params: Record<string, unknown>) => void requestCalls.push(params),
}));

interface Call {
  url: string;
  init: RequestInit;
}

/** Fake fetch. It records the URL (the token comes from the fake `credential`), then answers as the Bot API does. */
function stubFetch(status = 200, answer: unknown = { ok: true, result: { message_id: 673 } }) {
  const calls: Call[] = [];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(answer), { status });
  });
  return calls;
}

afterEach(() => {
  vi.unstubAllGlobals();
  requestCalls.length = 0;
  credentialCalls.length = 0;
  supabaseSeen.length = 0;
});

/** The client of one run, with a counter. */
async function clientWith() {
  const { createTelegramClient } = await import("./common.ts");
  const { countFetches } = await import("@automations/shared");
  const counter = countFetches(async () => new Response(""));
  clients.push(counter);
  return createTelegramClient(counter);
}
const clients: Array<{ count(): { total: number; hosts: Record<string, number> } }> = [];

const markup = { inline_keyboard: [[{ text: "Paid", callback_data: "pay:p1:paid" }]] };

describe("telegramClient", () => {
  it("sends sendPhoto as a multipart upload through fetch with exact bytes", async () => {
    const calls = stubFetch();
    const telegramClient = await clientWith();
    const result = await telegramClient.call("sendPhoto", { chat_id: "1000001", photo: PNG, caption: "Line 1\nŻółć", reply_markup: markup });

    expect(requestCalls).toHaveLength(0);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe(`https://api.telegram.org/bot${FAKE_TOKEN}/sendPhoto`); // the URL credential adds the path to the stored URL
    expect(call!.init.method).toBe("POST");
    const contentType = new Headers(call!.init.headers).get("content-type") ?? "";
    const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(contentType)![1]!;
    expect(boundary).toMatch(/^[A-Za-z0-9-]{16,}$/);

    const head =
      `--${boundary}\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n1000001\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="caption"\r\n\r\nLine 1\nŻółć\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="reply_markup"\r\n\r\n${JSON.stringify(markup)}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="qr.png"\r\nContent-Type: image/png\r\n\r\n`;
    const tail = `\r\n--${boundary}--\r\n`;
    const expected = Buffer.concat([Buffer.from(head), Buffer.from(PNG), Buffer.from(tail)]);
    const body = call!.init.body as Uint8Array;
    expect(Buffer.from(body).equals(expected)).toBe(true);
    expect(Buffer.from(body).subarray(Buffer.byteLength(head), Buffer.byteLength(head) + 4)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    expect(result).toEqual({ ok: true, result: { message_id: 673 } });
  });

  it("leaves out reply_markup when there is none", async () => {
    const calls = stubFetch();
    const telegramClient = await clientWith();
    await telegramClient.call("sendPhoto", { chat_id: "1000001", photo: PNG, caption: "c" });
    const text = Buffer.from(calls[0]!.init.body as Uint8Array).toString("latin1");
    expect(text).not.toContain("reply_markup");
    expect(text).toContain('name="photo"; filename="qr.png"');
  });

  it("opens credential(\"telegram-bot\") only for sendPhoto, and counts the upload for api.telegram.org", async () => {
    stubFetch();
    const client = await clientWith();
    await client.call("editMessageCaption", { chat_id: "1", message_id: 5, caption: "x" });
    expect(credentialCalls).toEqual([]);
    await client.call("sendPhoto", { chat_id: "1", photo: PNG, caption: "c" });
    expect(credentialCalls).toEqual(["telegram-bot"]);
    expect(clients.at(-1)!.count()).toEqual({ total: 1, hosts: { "api.telegram.org": 1 } });
  });

  it("throws on an HTTP error or ok:false and never names the token", async () => {
    stubFetch(400, { ok: false, description: "Bad Request" });
    const telegramClient = await clientWith();
    const error = await telegramClient.call("sendPhoto", { chat_id: "1", photo: PNG, caption: "c" }).catch((e: Error) => e);
    expect((error as Error).message).toBe("telegram sendPhoto failed with status 400");
    stubFetch(200, { ok: false });
    await expect(telegramClient.call("sendPhoto", { chat_id: "1", photo: PNG, caption: "c" })).rejects.toThrow("status 200");
  });

  it("keeps the token out of every error, also when fetch throws with the URL", async () => {
    vi.stubGlobal("fetch", async (url: string) => {
      throw new Error(`connect failed: ${url}`);
    });
    const telegramClient = await clientWith();
    const error = await telegramClient.call("sendPhoto", { chat_id: "1", photo: PNG, caption: "c" }).catch((e: Error) => e);
    expect((error as Error).message).toBe("telegram sendPhoto request failed");
    expect(String(error)).not.toContain(FAKE_TOKEN);
  });

  it("names the credential only when telegram-bot is not available, and sends nothing", async () => {
    const calls = stubFetch();
    const { createTelegramClient } = await import("./common.ts");
    const { countFetches } = await import("@automations/shared");
    const kody = await import("kody:runtime");
    vi.spyOn(kody, "credential").mockRejectedValueOnce(new Error(`denied ${FAKE_TOKEN}`));
    const client = createTelegramClient(countFetches(async () => new Response("")));
    const error = await client.call("sendPhoto", { chat_id: "1", photo: PNG, caption: "c" }).catch((e: Error) => e);
    expect((error as Error).message).toBe("Kody credential telegram-bot is not available.");
    expect(calls).toHaveLength(0);
  });

  it("rejects sendPhoto without PNG bytes and sends nothing", async () => {
    const calls = stubFetch();
    const telegramClient = await clientWith();
    await expect(telegramClient.call("sendPhoto", { chat_id: "1", photo: "file-id", caption: "c" })).rejects.toThrow("photo bytes");
    expect(calls).toHaveLength(0);
  });

  it("keeps the other methods on the Kody telegram request", async () => {
    const calls = stubFetch();
    const telegramClient = await clientWith();
    await telegramClient.call("editMessageCaption", { chat_id: "1000001", message_id: 5, caption: "x" });
    expect(calls).toHaveLength(0);
    expect(requestCalls).toEqual([
      { method: "editMessageCaption", params: { chat_id: "1000001", message_id: 5, caption: "x" }, secretName: "TELEGRAM_BOT_TOKEN", confirm: true },
    ]);
  });
});

describe("entryDeps", () => {
  it("opens credential(\"supabase\") one time and sends Supabase requests without apikey or authorization from the code", async () => {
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

describe("paymentPhotos default", () => {
  it("is false in entryDeps when the stored config does not set it", async () => {
    const { entryDeps } = await import("./common.ts");
    expect((await entryDeps()).paymentPhotos).toBe(false);
  });
});
