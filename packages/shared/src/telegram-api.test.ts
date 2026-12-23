import { describe, expect, it } from "vitest";
import { postTelegramMultipart, telegramApiUrl } from "./telegram-api.ts";

const FAKE_TOKEN = "123456:FAKE-bot-token";
const body = new Uint8Array([1, 2, 3]);

function fakeFetch(status = 200, answer: unknown = { ok: true, result: { message_id: 7 } }) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchFn = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(answer), { status });
  };
  return { calls, fetchFn };
}

describe("telegramApiUrl", () => {
  it("puts the token in the path of the method", () => {
    expect(telegramApiUrl("sendPhoto", FAKE_TOKEN)).toBe(`https://api.telegram.org/bot${FAKE_TOKEN}/sendPhoto`);
  });
});

describe("postTelegramMultipart", () => {
  it("posts the body to the method URL with the token of the source", async () => {
    const telegram = fakeFetch();
    const answer = await postTelegramMultipart(telegram.fetchFn, async () => FAKE_TOKEN, "sendPhoto", "B", body);
    expect(answer).toEqual({ ok: true, result: { message_id: 7 } });
    expect(telegram.calls).toHaveLength(1);
    expect(telegram.calls[0]!.url).toBe(`https://api.telegram.org/bot${FAKE_TOKEN}/sendPhoto`);
    expect(telegram.calls[0]!.init.method).toBe("POST");
    expect((telegram.calls[0]!.init.headers as Record<string, string>)["content-type"]).toBe("multipart/form-data; boundary=B");
    expect(telegram.calls[0]!.init.body).toBe(body);
  });

  it("rejects on an HTTP error or ok: false with the status only", async () => {
    const failed = await postTelegramMultipart(fakeFetch(502, {}).fetchFn, async () => FAKE_TOKEN, "sendPhoto", "B", body).catch((e: Error) => e);
    expect((failed as Error).message).toBe("telegram sendPhoto failed with status 502");
    await expect(postTelegramMultipart(fakeFetch(200, { ok: false }).fetchFn, async () => FAKE_TOKEN, "sendDocument", "B", body)).rejects.toThrow(
      "telegram sendDocument failed with status 200",
    );
  });

  it("hides the token when the fetch itself throws with the URL in the message", async () => {
    const leaky = async (url: string): Promise<Response> => {
      throw new Error(`connect failed: ${url}`);
    };
    const error = await postTelegramMultipart(leaky, async () => FAKE_TOKEN, "sendPhoto", "B", body).catch((e: Error) => e);
    expect((error as Error).message).toBe("telegram sendPhoto request failed");
    expect(String(error)).not.toContain(FAKE_TOKEN);
  });

  it("sends nothing when the token source fails, and keeps its message", async () => {
    const telegram = fakeFetch();
    const source = async (): Promise<string> => {
      throw new Error("Kody credential TELEGRAM_BOT_TOKEN is not available.");
    };
    await expect(postTelegramMultipart(telegram.fetchFn, source, "sendPhoto", "B", body)).rejects.toThrow("TELEGRAM_BOT_TOKEN");
    expect(telegram.calls).toHaveLength(0);
  });
});
