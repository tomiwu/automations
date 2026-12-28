import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { fakeKodyCredential } from "../../shared/src/kody-fake.test-fixtures.ts";
import { DOCUMENT_SIZE_LIMIT, sendDocumentBody, sendTelegramDocument } from "./telegram-document.ts";

const sample = new Uint8Array(readFileSync(new URL("./fixtures/sample.pdf", import.meta.url)));
const FAKE_TOKEN = "123456:FAKE-bot-token";
const sha = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

interface Call {
  url: string;
  init: RequestInit;
}

function fakeTelegram(status = 200, answer: unknown = { ok: true, result: { message_id: 7 } }) {
  const calls: Call[] = [];
  const fetchFn = async (url: string, init: RequestInit = {}) => {
    calls.push({ url, init });
    return new Response(JSON.stringify(answer), { status });
  };
  return { calls, fetchFn };
}

describe("sendDocumentBody", () => {
  it("is the exact multipart body with the file bytes unchanged", () => {
    const body = sendDocumentBody({ chatId: "1000001", fileName: "sample.pdf", caption: "File: sample.pdf", bytes: sample, contentType: "application/pdf" }, "B");
    const head =
      '--B\r\nContent-Disposition: form-data; name="chat_id"\r\n\r\n1000001\r\n' +
      '--B\r\nContent-Disposition: form-data; name="caption"\r\n\r\nFile: sample.pdf\r\n' +
      '--B\r\nContent-Disposition: form-data; name="document"; filename="sample.pdf"\r\nContent-Type: application/pdf\r\n\r\n';
    const tail = "\r\n--B--\r\n";
    const expected = Buffer.concat([Buffer.from(head), Buffer.from(sample), Buffer.from(tail)]);
    expect(Buffer.from(body).equals(expected)).toBe(true);
    const file = body.slice(Buffer.byteLength(head), body.byteLength - Buffer.byteLength(tail));
    expect(sha(file)).toBe(sha(sample));
  });

  it("keeps a file name from breaking the multipart frame", () => {
    const text = new TextDecoder().decode(sendDocumentBody({ chatId: "1", fileName: 'a"\r\nb.pdf', caption: "", bytes: new Uint8Array() }, "B"));
    expect(text).toContain('filename="a___b.pdf"');
  });
});

describe("sendTelegramDocument", () => {
  it("posts the body to sendDocument to the relative path, and the Kody URL credential adds the token URL", async () => {
    const telegram = fakeTelegram();
    await sendTelegramDocument(telegram.fetchFn, { chatId: "1000001", fileName: "sample.pdf", caption: "c", bytes: sample }, "B");
    expect(telegram.calls).toHaveLength(1);
    const [call] = telegram.calls;
    expect(call!.url).toBe("/sendDocument");
    expect(call!.init.method).toBe("POST");
    expect((call!.init.headers as Record<string, string>)["content-type"]).toBe("multipart/form-data; boundary=B");
    expect(call!.init.body).toBeInstanceOf(Uint8Array);
  });

  it("refuses a file over the size limit without a request", async () => {
    const telegram = fakeTelegram();
    const big = { byteLength: DOCUMENT_SIZE_LIMIT + 1 } as Uint8Array;
    await expect(sendTelegramDocument(telegram.fetchFn, { chatId: "1", fileName: "x", caption: "", bytes: big })).rejects.toThrow("size limit");
    expect(telegram.calls).toHaveLength(0);
  });

  it("never puts the token in a thrown error", async () => {
    const leaky = async (url: string): Promise<Response> => {
      throw new Error(`connect failed: ${url}`);
    };
    const upload = { chatId: "1", fileName: "x", caption: "", bytes: sample };
    const failures = await Promise.all([
      sendTelegramDocument(leaky, upload).catch((e: Error) => e),
      sendTelegramDocument(fakeTelegram(502, {}).fetchFn, upload).catch((e: Error) => e),
      sendTelegramDocument(fakeTelegram(200, { ok: false, description: FAKE_TOKEN }).fetchFn, upload).catch((e: Error) => e),
    ]);
    for (const failure of failures) {
      expect(failure).toBeInstanceOf(Error);
      expect(String(failure)).not.toContain(FAKE_TOKEN);
    }
  });

  it("posts through a URL credential: the stored URL gets the path, the header and the bytes stay", async () => {
    const telegram = fakeTelegram();
    const credential = fakeKodyCredential({ kind: "url", hosts: ["api.telegram.org"], inject: {}, baseUrl: `https://api.telegram.org/bot${FAKE_TOKEN}`, upstream: telegram.fetchFn });
    await sendTelegramDocument(credential.fetch, { chatId: "1000001", fileName: "sample.pdf", caption: "c", bytes: sample, contentType: "application/pdf" }, "B");
    const [call] = telegram.calls;
    expect(call!.url).toBe(`https://api.telegram.org/bot${FAKE_TOKEN}/sendDocument`);
    expect(new Headers(call!.init.headers).get("content-type")).toBe("multipart/form-data; boundary=B");
    expect(Buffer.from(call!.init.body as Uint8Array).includes(Buffer.from(sample))).toBe(true);
  });

  it("rejects on an HTTP error or ok: false, with the status only", async () => {
    await expect(sendTelegramDocument(fakeTelegram(502, {}).fetchFn, { chatId: "1", fileName: "secret-name.pdf", caption: "", bytes: sample })).rejects.toThrow(
      "telegram sendDocument failed with status 502",
    );
    await expect(sendTelegramDocument(fakeTelegram(200, { ok: false }).fetchFn, { chatId: "1", fileName: "x", caption: "", bytes: sample })).rejects.toThrow("status 200");
  });
});
