import { createMemoryStorage } from "@automations/librus-data";
import { describe, expect, it } from "vitest";
import { deliverPending, documentTimeout, redactSecretPlaceholders, splitForTelegram, withTimeout, type Messenger } from "./deliver.ts";
import { FAMILY_ID } from "./test-fixtures.ts";

const entry = (key: string, chatId: string, text = "text") => ({ key, familyId: FAMILY_ID, chatId, text });

function messenger(fail: string[] = []) {
  const sent: string[] = [];
  const m: Messenger = {
    async send(chatId, text) {
      if (fail.includes(chatId)) throw new Error("send failed");
      sent.push(`${chatId}|${text}`);
    },
    async sendDocument(chatId, fileName, bytes, caption) {
      if (fail.includes(chatId)) throw new Error("send failed");
      sent.push(`${chatId}|doc:${fileName}:${bytes.byteLength}|${caption}`);
    },
  };
  return { m, sent };
}

describe("deliverPending", () => {
  it("delivers in order and marks entries delivered", async () => {
    const storage = createMemoryStorage();
    await storage.enqueueNotification(entry("a", "1000001", "one"));
    await storage.enqueueNotification(entry("b", "1000002", "two"));
    const { m, sent } = messenger();
    await deliverPending({ storage, familyId: FAMILY_ID, messenger: m, chatIds: ["1000001", "1000002"] });
    expect(sent).toEqual(["1000001|one", "1000002|two"]);
    expect(await storage.pendingNotifications(FAMILY_ID)).toEqual([]);
  });

  it("leaves the payment entries of payments-watch in the Outbox, and delivers them only with entries all", async () => {
    const storage = createMemoryStorage();
    await storage.enqueueNotifications([entry("payment:p1:1000001", "1000001", "pay"), entry("payments-notice:fetch-cap:d:1000001", "1000001", "cap"), entry("report:c1:d:1000001", "1000001", "report")]);
    const { m, sent } = messenger();
    await deliverPending({ storage, familyId: FAMILY_ID, messenger: m, chatIds: ["1000001"] });
    expect(sent).toEqual(["1000001|report"]);
    expect((await storage.pendingNotifications(FAMILY_ID)).map((row) => row.key)).toEqual(["payment:p1:1000001", "payments-notice:fetch-cap:d:1000001"]);
    await deliverPending({ storage, familyId: FAMILY_ID, messenger: m, chatIds: ["1000001"], entries: "all" });
    expect(sent).toEqual(["1000001|report", "1000001|pay", "1000001|cap"]);
  });

  it("marks all sent entries in one write, also when a send failed", async () => {
    const storage = createMemoryStorage();
    const batches: (readonly string[])[] = [];
    const markMany = storage.markDeliveredMany;
    storage.markDeliveredMany = async (keys) => {
      batches.push(keys);
      await markMany(keys);
    };
    await storage.enqueueNotifications([entry("a", "1000001"), entry("b", "1000002"), entry("c", "1000001")]);
    const { m } = messenger(["1000002"]);
    await expect(deliverPending({ storage, familyId: FAMILY_ID, messenger: m, chatIds: ["1000001", "1000002"] })).rejects.toThrow();
    expect(batches).toEqual([["a", "c"]]);
    expect((await storage.pendingNotifications(FAMILY_ID)).map((e) => e.key)).toEqual(["b"]);
  });

  it("holds back only the chat that failed, then rejects", async () => {
    const storage = createMemoryStorage();
    await storage.enqueueNotification(entry("a", "1000001"));
    await storage.enqueueNotification(entry("b", "1000001"));
    await storage.enqueueNotification(entry("c", "1000002"));
    const { m, sent } = messenger(["1000001"]);
    const lines: string[] = [];
    await expect(
      deliverPending({ storage, familyId: FAMILY_ID, messenger: m, chatIds: ["1000001", "1000002"], log: (l) => lines.push(l) }),
    ).rejects.toThrow("send failed");
    expect(sent).toEqual(["1000002|text"]);
    expect((await storage.pendingNotifications(FAMILY_ID)).map((e) => e.key)).toEqual(["a", "b"]);
    expect(lines).toEqual(["deliver: queued=3 sent=1 failed=1"]);
  });

  it("ignores entries of chats that are not Recipients", async () => {
    const storage = createMemoryStorage();
    await storage.enqueueNotification(entry("a", "9999999"));
    const { m, sent } = messenger();
    await deliverPending({ storage, familyId: FAMILY_ID, messenger: m, chatIds: ["1000001"] });
    expect(sent).toEqual([]);
  });

  it("leaves entries queued when the time budget is used", async () => {
    const storage = createMemoryStorage();
    await storage.enqueueNotification(entry("a", "1000001"));
    const { m, sent } = messenger();
    let time = 0;
    await deliverPending({ storage, familyId: FAMILY_ID, messenger: m, chatIds: ["1000001"], budgetMs: 10, clock: () => (time += 100) });
    expect(sent).toEqual([]);
  });

  it("delivers a document after the text and marks it delivered only on success", async () => {
    const storage = createMemoryStorage();
    await storage.putAttachment(`${FAMILY_ID}/m1/att-001`, new Uint8Array([1, 2, 3]), "application/pdf");
    await storage.enqueueNotifications([
      entry("text-a", "1000001", "hello"),
      {
        key: "doc-a",
        familyId: FAMILY_ID,
        chatId: "1000001",
        kind: "document",
        text: "sample.pdf",
        storagePath: `${FAMILY_ID}/m1/att-001`,
        fileName: "sample.pdf",
      },
    ]);
    const { m, sent } = messenger();
    await deliverPending({ storage, familyId: FAMILY_ID, messenger: m, chatIds: ["1000001"] });
    expect(sent).toEqual(["1000001|hello", "1000001|doc:sample.pdf:3|sample.pdf"]);
    expect(await storage.pendingNotifications(FAMILY_ID)).toEqual([]);
  });

  it("gives a slow document upload more time than a text send", async () => {
    const storage = createMemoryStorage();
    await storage.putAttachment(`${FAMILY_ID}/m1/att-001`, new Uint8Array([1, 2]), "application/pdf");
    await storage.enqueueNotifications([
      {
        key: "doc-a",
        familyId: FAMILY_ID,
        chatId: "1000001",
        kind: "document",
        text: "sample.pdf",
        storagePath: `${FAMILY_ID}/m1/att-001`,
        fileName: "sample.pdf",
      },
    ]);
    const sent: string[] = [];
    const slow: Messenger = {
      send: () => new Promise((resolve) => setTimeout(resolve, 60)),
      sendDocument: (chatId, fileName) => new Promise((resolve) => setTimeout(() => resolve(void sent.push(`${chatId}|${fileName}`)), 60)),
    };
    await deliverPending({ storage, familyId: FAMILY_ID, messenger: slow, chatIds: ["1000001"], sendTimeoutMs: 10, documentTimeoutMs: 500 });
    expect(sent).toEqual(["1000001|sample.pdf"]);
    await storage.enqueueNotification(entry("text-a", "1000001", "hello"));
    await expect(
      deliverPending({ storage, familyId: FAMILY_ID, messenger: slow, chatIds: ["1000001"], sendTimeoutMs: 10, documentTimeoutMs: 500 }),
    ).rejects.toThrow("telegram send timed out");
  });

  it.each([
    [60_000, 20_000, 45_000, 45_000],
    [30_000, 20_000, 45_000, 30_000],
    [5_000, 20_000, 45_000, 20_000],
  ])("documentTimeout(%i, %i, %i) is %i", (remaining, text, document, expected) => {
    expect(documentTimeout(remaining, text, document)).toBe(expected);
  });

  it("sends the text before a document queued at the same time", async () => {
    const storage = createMemoryStorage();
    await storage.putAttachment(`${FAMILY_ID}/m1/att-001`, new Uint8Array([1]), "application/pdf");
    const doc = {
      key: "doc-a",
      familyId: FAMILY_ID,
      chatId: "1000001",
      kind: "document" as const,
      text: "sample.pdf",
      storagePath: `${FAMILY_ID}/m1/att-001`,
      fileName: "sample.pdf",
    };
    await storage.enqueueNotifications([doc, entry("text-a", "1000001", "hello")]);
    const same = new Date(0);
    const pending = storage.pendingNotifications;
    storage.pendingNotifications = async (familyId) => (await pending(familyId)).map((e) => ({ ...e, queuedAt: same }));
    const { m, sent } = messenger();
    await deliverPending({ storage, familyId: FAMILY_ID, messenger: m, chatIds: ["1000001"] });
    expect(sent).toEqual(["1000001|hello", "1000001|doc:sample.pdf:1|sample.pdf"]);
  });

  it("retries a document after a 502 and keeps order", async () => {
    const storage = createMemoryStorage();
    await storage.putAttachment(`${FAMILY_ID}/m1/att-001`, new Uint8Array([9]), "application/pdf");
    await storage.enqueueNotifications([
      entry("text-a", "1000001", "hello"),
      {
        key: "doc-a",
        familyId: FAMILY_ID,
        chatId: "1000001",
        kind: "document",
        text: "sample.pdf",
        storagePath: `${FAMILY_ID}/m1/att-001`,
        fileName: "sample.pdf",
      },
    ]);
    let attempts = 0;
    const sent: string[] = [];
    const m: Messenger = {
      async send(chatId, text) {
        sent.push(`${chatId}|${text}`);
      },
      async sendDocument() {
        attempts += 1;
        if (attempts === 1) throw new Error("Telegram sendDocument failed with status 502");
        sent.push("1000001|doc:sample.pdf:1|sample.pdf");
      },
    };
    await expect(deliverPending({ storage, familyId: FAMILY_ID, messenger: m, chatIds: ["1000001"] })).rejects.toThrow("502");
    expect((await storage.pendingNotifications(FAMILY_ID)).map((e) => e.key)).toEqual(["doc-a"]);
    await deliverPending({ storage, familyId: FAMILY_ID, messenger: m, chatIds: ["1000001"] });
    expect(sent).toEqual(["1000001|hello", "1000001|doc:sample.pdf:1|sample.pdf"]);
  });

  it("redacts secret placeholders", async () => {
    const storage = createMemoryStorage();
    await storage.enqueueNotification(entry("a", "1000001", "x {{secret:NAME}} y"));
    const { m, sent } = messenger();
    await deliverPending({ storage, familyId: FAMILY_ID, messenger: m, chatIds: ["1000001"] });
    expect(sent).toEqual(["1000001|x [secret] y"]);
  });
});

describe("helpers", () => {
  it("withTimeout rejects a slow promise", async () => {
    await expect(withTimeout(new Promise(() => {}), 5, "job")).rejects.toThrow("job timed out after 0s");
    await expect(withTimeout(Promise.resolve(1), 50, "job")).resolves.toBe(1);
  });

  it("splitForTelegram keeps short text and splits long text", () => {
    expect(splitForTelegram("a\nb")).toEqual(["a\nb"]);
    expect(splitForTelegram("aaa\nbbb\nccc", 7)).toEqual(["aaa\nbbb", "ccc"]);
    expect(splitForTelegram("abcdefgh", 3)).toEqual(["abc", "def", "gh"]);
  });

  it("redactSecretPlaceholders leaves other text", () => {
    expect(redactSecretPlaceholders("a {{ secret/x:N }} b")).toBe("a [secret] b");
    expect(redactSecretPlaceholders("plain")).toBe("plain");
  });
});
