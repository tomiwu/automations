import { afterEach, describe, expect, it, vi } from "vitest";

const FAKE_TOKEN = "123456:FAKE-bot-token";
const PUBLIC_KEY = "sb_publishable_FAKE0123456789abcdef";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0xff, 0x0d, 0x0a, 0x80]);

const requestCalls: Array<Record<string, unknown>> = [];
const credentialCalls: string[] = [];
let botFetch: (url: string, init: RequestInit) => Promise<Response> = async () => new Response("{}");
let botAvailable = true;

const KEY = Buffer.from("fake-key-for-tests-only-01234567").toString("base64");
const STORED = JSON.stringify({ supabaseUrl: "https://example.supabase.co", familyId: "family-1", credentialKey: KEY, supabaseApiKey: PUBLIC_KEY });

/** A fake `KodyCredentialClient`: it holds no value, and `fetch` goes to the fake of the test. */
const fakeClient = (name: string, host: string, fetch: (url: string, init: RequestInit) => Promise<Response>) => ({
  name,
  scope: "org",
  kind: name === "telegram-bot" ? "url" : "secret",
  hosts: [host],
  fetch: (url: string | URL, init: RequestInit = {}) => fetch(String(url), init),
  sign: async () => undefined,
  callTool: async () => undefined,
});

vi.mock("kody:runtime", () => ({
  credential: async (name: string) => {
    credentialCalls.push(name);
    if (name === "supabase") return fakeClient(name, "example.supabase.co", async () => new Response("[]"));
    if (name === "telegram-bot" && botAvailable) return fakeClient(name, "api.telegram.org", (url, init) => botFetch(url, init));
    return undefined;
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

/** Fake bot fetch of the credential. It records the relative URL, then answers as the Bot API does. */
function stubFetch(status = 200, answer: unknown = { ok: true, result: { message_id: 673 } }) {
  const calls: Call[] = [];
  botFetch = async (url, init) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(answer), { status });
  };
  return calls;
}

afterEach(() => {
  requestCalls.length = 0;
  credentialCalls.length = 0;
  botAvailable = true;
});

const markup = { inline_keyboard: [[{ text: "Paid", callback_data: "pay:p1:paid" }]] };

describe("telegramClient", () => {
  it("sends sendPhoto as a multipart upload through fetch with exact bytes", async () => {
    const calls = stubFetch();
    const { telegramClient } = await import("./common.ts");
    const result = await telegramClient.call("sendPhoto", { chat_id: "1000001", photo: PNG, caption: "Line 1\nŻółć", reply_markup: markup });

    expect(requestCalls).toHaveLength(0);
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call!.url).toBe("/sendPhoto");
    expect(credentialCalls).toEqual(["telegram-bot"]);
    expect(call!.init.method).toBe("POST");
    const contentType = (call!.init.headers as Record<string, string>)["content-type"] ?? "";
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
    const { telegramClient } = await import("./common.ts");
    await telegramClient.call("sendPhoto", { chat_id: "1000001", photo: PNG, caption: "c" });
    const text = Buffer.from(calls[0]!.init.body as Uint8Array).toString("latin1");
    expect(text).not.toContain("reply_markup");
    expect(text).toContain('name="photo"; filename="qr.png"');
  });

  it("throws on an HTTP error or ok:false and never names the token", async () => {
    stubFetch(400, { ok: false, description: "Bad Request" });
    const { telegramClient } = await import("./common.ts");
    const error = await telegramClient.call("sendPhoto", { chat_id: "1", photo: PNG, caption: "c" }).catch((e: Error) => e);
    expect((error as Error).message).toBe("telegram sendPhoto failed with status 400");
    stubFetch(200, { ok: false });
    await expect(telegramClient.call("sendPhoto", { chat_id: "1", photo: PNG, caption: "c" })).rejects.toThrow("status 200");
  });

  it("keeps the token out of every error, also when fetch throws with the URL", async () => {
    botFetch = async () => {
      throw new Error(`connect failed: https://api.telegram.org/bot${FAKE_TOKEN}/sendPhoto`);
    };
    const { telegramClient } = await import("./common.ts");
    const error = await telegramClient.call("sendPhoto", { chat_id: "1", photo: PNG, caption: "c" }).catch((e: Error) => e);
    expect((error as Error).message).toBe("telegram sendPhoto request failed");
    expect(String(error)).not.toContain(FAKE_TOKEN);
  });

  it("opens the telegram-bot credential only for a photo upload, and a missing one does not stop a text", async () => {
    botAvailable = false;
    const { telegramClient, telegramMessenger } = await import("./common.ts");
    await telegramMessenger.send("1000001", "text");
    await telegramClient.call("editMessageCaption", { chat_id: "1000001", message_id: 5, caption: "x" });
    expect(credentialCalls).toEqual([]);
    const error = await telegramClient.call("sendPhoto", { chat_id: "1", photo: PNG, caption: "c" }).catch((e: Error) => e);
    expect((error as Error).message).toBe("Kody credential telegram-bot is not available.");
    expect(credentialCalls).toEqual(["telegram-bot"]);
  });

  it("rejects sendPhoto without PNG bytes and sends nothing", async () => {
    const calls = stubFetch();
    const { telegramClient } = await import("./common.ts");
    await expect(telegramClient.call("sendPhoto", { chat_id: "1", photo: "file-id", caption: "c" })).rejects.toThrow("photo bytes");
    expect(calls).toHaveLength(0);
  });

  it("keeps the other methods on the Kody telegram request", async () => {
    const calls = stubFetch();
    const { telegramClient } = await import("./common.ts");
    await telegramClient.call("editMessageCaption", { chat_id: "1000001", message_id: 5, caption: "x" });
    expect(calls).toHaveLength(0);
    expect(requestCalls).toEqual([
      { method: "editMessageCaption", params: { chat_id: "1000001", message_id: 5, caption: "x" }, secretName: "TELEGRAM_BOT_TOKEN", confirm: true },
    ]);
  });
});

describe("paymentPhotos default", () => {
  it("is false in entryDeps when the stored config does not set it", async () => {
    const { entryDeps } = await import("./common.ts");
    expect((await entryDeps()).paymentPhotos).toBe(false);
  });

  it("opens credential(\"supabase\") one time for each entryDeps, with a literal name", async () => {
    const { entryDeps } = await import("./common.ts");
    credentialCalls.length = 0;
    const deps = await entryDeps();
    await deps.storage.keepalive();
    await deps.storage.keepalive();
    expect(credentialCalls).toEqual(["supabase"]);
  });
});
