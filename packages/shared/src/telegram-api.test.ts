import { describe, expect, it } from "vitest";
import { fakeKodyCredential } from "./kody-fake.test-fixtures.ts";
import { postTelegramMultipart } from "./telegram-api.ts";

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

describe("postTelegramMultipart", () => {
  it("posts the body to the relative path of the method, with the multipart header", async () => {
    const telegram = fakeFetch();
    const answer = await postTelegramMultipart(telegram.fetchFn, "sendPhoto", "B", body);
    expect(answer).toEqual({ ok: true, result: { message_id: 7 } });
    expect(telegram.calls).toHaveLength(1);
    expect(telegram.calls[0]!.url).toBe("/sendPhoto");
    expect(telegram.calls[0]!.init.method).toBe("POST");
    expect((telegram.calls[0]!.init.headers as Record<string, string>)["content-type"]).toBe("multipart/form-data; boundary=B");
    expect(telegram.calls[0]!.init.body).toBe(body);
  });

  it("reaches the Bot API through a URL credential that adds the path to the stored URL", async () => {
    const telegram = fakeFetch();
    const credential = fakeKodyCredential({ kind: "url", hosts: ["api.telegram.org"], inject: {}, baseUrl: `https://api.telegram.org/bot${FAKE_TOKEN}`, upstream: telegram.fetchFn });
    await postTelegramMultipart(credential.fetch, "sendDocument", "B", body);
    expect(telegram.calls[0]!.url).toBe(`https://api.telegram.org/bot${FAKE_TOKEN}/sendDocument`);
    expect(new Headers(telegram.calls[0]!.init.headers).get("content-type")).toBe("multipart/form-data; boundary=B");
    expect(telegram.calls[0]!.init.body).toBe(body);
  });

  it("rejects on an HTTP error or ok: false with the method and the status only", async () => {
    const failed = await postTelegramMultipart(fakeFetch(502, {}).fetchFn, "sendPhoto", "B", body).catch((e: Error) => e);
    expect((failed as Error).message).toBe("telegram sendPhoto failed with status 502");
    await expect(postTelegramMultipart(fakeFetch(200, { ok: false }).fetchFn, "sendDocument", "B", body)).rejects.toThrow("telegram sendDocument failed with status 200");
  });

  it("hides the details when the fetch itself throws with a URL in the message", async () => {
    const leaky = async (url: string): Promise<Response> => {
      throw new Error(`connect failed: ${url} ${FAKE_TOKEN}`);
    };
    const error = await postTelegramMultipart(leaky, "sendPhoto", "B", body).catch((e: Error) => e);
    expect((error as Error).message).toBe("telegram sendPhoto request failed");
    expect(String(error)).not.toContain(FAKE_TOKEN);
  });
});
