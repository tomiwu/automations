import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { buildRedactor, MASK } from "./redact.ts";
import { EVENTS, eventBody, parseWebhookFile, sendEvent, signature, type WebhookDeps } from "./webhook.ts";

const FAKE_KEY = "fake-webhook-key-0123456789";
const FAKE_TOKEN = "ghp_FAKE0123456789";
const config = { url: "https://hooks.example.com/loop", key: FAKE_KEY };
const at = new Date("2026-12-08T10:00:00Z");

function deps(overrides: Partial<WebhookDeps> = {}) {
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  const logs: string[] = [];
  const all: WebhookDeps = {
    fetch: async (url, init) => { calls.push({ url, headers: init.headers, body: init.body }); return { ok: true, status: 204 }; },
    redact: buildRedactor([FAKE_KEY]),
    now: () => at,
    log: (line) => logs.push(line),
    timeoutMs: 1000,
    ...overrides,
  };
  return { all, calls, logs };
}

describe("parseWebhookFile", () => {
  it("reads the URL and the key, with or without quotes", () => {
    expect(parseWebhookFile(`# note\nLOOP_WEBHOOK_URL="https://hooks.example.com/loop"\nLOOP_WEBHOOK_KEY=${FAKE_KEY}\n`)).toEqual(config);
  });
  it("is off without a key, without a URL or with a URL that is not https", () => {
    expect(parseWebhookFile(`LOOP_WEBHOOK_URL=http://hooks.example.com/loop\nLOOP_WEBHOOK_KEY=${FAKE_KEY}`)).toBeUndefined();
    expect(parseWebhookFile(`LOOP_WEBHOOK_URL=https://hooks.example.com/loop`)).toBeUndefined();
    expect(parseWebhookFile(`LOOP_WEBHOOK_KEY=${FAKE_KEY}`)).toBeUndefined();
    expect(parseWebhookFile(`LOOP_WEBHOOK_URL=file:///etc/x\nLOOP_WEBHOOK_KEY=${FAKE_KEY}`)).toBeUndefined();
    expect(parseWebhookFile("")).toBeUndefined();
  });
});

describe("events", () => {
  it("has the five events of the plan", () => {
    expect([...EVENTS]).toEqual(["pr_opened", "ci_failed", "loop_idle", "loop_crashed", "done"]);
  });
});

describe("eventBody", () => {
  it("is JSON with the event, the time and the data", () => {
    expect(JSON.parse(eventBody("pr_opened", { repo: "owner/example", issue: 5, pr: "https://example.com/pr/1" }, at, (t) => t)))
      .toEqual({ event: "pr_opened", at: "2026-12-08T10:00:00.000Z", repo: "owner/example", issue: 5, pr: "https://example.com/pr/1" });
  });
});

describe("sendEvent", () => {
  it("posts a signed body and never sends the key", async () => {
    const { all, calls } = deps();
    expect(await sendEvent(config, "done", { repo: "owner/example", exit_code: 0 }, all)).toBe(true);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect(call.url).toBe(config.url);
    expect(call.headers["x-loop-event"]).toBe("done");
    expect(call.headers["x-loop-signature"]).toBe(`sha256=${createHmac("sha256", FAKE_KEY).update(call.body).digest("hex")}`);
    expect(call.headers["x-loop-signature"]).toBe(signature(FAKE_KEY, call.body));
    expect(JSON.stringify(call)).not.toContain(FAKE_KEY);
  });

  it("masks a secret in the message before the send (redaction)", async () => {
    const { all, calls } = deps({ redact: buildRedactor([FAKE_KEY]) });
    await sendEvent(config, "loop_crashed", { message: `boom ${FAKE_KEY} and ${FAKE_TOKEN}` }, all);
    expect(calls[0]!.body).toContain(MASK);
    expect(calls[0]!.body).not.toContain(FAKE_KEY);
    expect(calls[0]!.body).not.toContain(FAKE_TOKEN);
  });

  it("does nothing when the webhook is off", async () => {
    const { all, calls } = deps();
    expect(await sendEvent(undefined, "done", {}, all)).toBe(false);
    expect(calls).toHaveLength(0);
  });

  it("logs a bad status and a network error, without the URL or the key, and does not throw", async () => {
    const bad = deps({ fetch: async () => ({ ok: false, status: 500 }) });
    expect(await sendEvent(config, "ci_failed", {}, bad.all)).toBe(false);
    expect(bad.logs).toEqual(["Webhook ci_failed: the receiver answered 500."]);

    const down = deps({ fetch: async () => { throw new Error(`connect failed ${config.url} ${FAKE_KEY}`); } });
    expect(await sendEvent(config, "loop_idle", {}, down.all)).toBe(false);
    expect(down.logs.join("\n")).not.toContain(FAKE_KEY);
    expect(down.logs.join("\n")).not.toContain(config.url);
  });
});
