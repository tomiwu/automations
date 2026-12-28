import { describe, expect, it } from "vitest";
import updates from "./test-fixtures/telegram-updates.json" with { type: "json" };
import { handleTelegramWebhook, type WebhookDeps } from "./telegram-router.ts";
import type { TelegramUpdate } from "./telegram-update.ts";

function setup(forwardPayment: WebhookDeps["forwardPayment"] = async () => undefined) {
  const forwarded: TelegramUpdate[] = [];
  const logs: string[] = [];
  const deps: WebhookDeps = {
    forwardPayment: (update) => {
      forwarded.push(update);
      return forwardPayment(update);
    },
    log: (message) => logs.push(message),
  };
  return { forwarded, logs, run: (raw: unknown) => handleTelegramWebhook(deps, raw) };
}

const envelope = (json: unknown) => ({ webhook: { name: "telegram" }, request: { json } });

describe("handleTelegramWebhook", () => {
  it.each([["Paid", updates.payPaid], ["Skip", updates.paySkip]])("forwards the %s press unchanged, once", async (_name, update) => {
    const { forwarded, logs, run } = setup();
    expect(await run(envelope(update))).toEqual({ ok: true });
    expect(forwarded).toEqual([update]);
    expect(forwarded[0]).toBe(update);
    expect(logs).toEqual([]);
  });

  it("forwards a bare update object too", async () => {
    const { forwarded, run } = setup();
    await run(updates.payPaid);
    expect(forwarded).toEqual([updates.payPaid]);
  });

  it.each([["message", updates.message], ["callback with other data", updates.otherCallback], ["callback without data", updates.callbackWithoutData]])(
    "keeps a %s in librus-watch: no forward, one log line without content",
    async (_name, update) => {
      const { forwarded, logs, run } = setup();
      expect(await run(envelope(update))).toEqual({ ok: true });
      expect(forwarded).toEqual([]);
      expect(logs).toEqual(["Update ignored: it is not a payment callback."]);
    },
  );

  it.each([["null", null], ["a text", "pay:x:paid"], ["a list", []], ["an envelope without json", { request: {} }], ["a body without update_id", { callback_query: { id: "q", data: "pay:x:paid" } }]])(
    "ignores %s and logs it",
    async (_name, raw) => {
      const { forwarded, logs, run } = setup();
      expect(await run(raw)).toEqual({ ok: true });
      expect(forwarded).toEqual([]);
      expect(logs).toEqual(["Update ignored: the input is not a Telegram update."]);
    },
  );

  it("rejects with an error that has no update content when the forward fails", async () => {
    const { run } = setup(async () => Promise.reject(new Error("failed for chat 1000001: Example caption")));
    const error = await run(envelope(updates.payPaid)).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(Error);
    const failure = error as Error;
    expect(failure.message).toBe("The payment callback was not delivered to payments-watch.");
    expect(failure.cause).toBeUndefined();
    for (const content of ["1000001", "Example caption", "example-payment", "cb-1"]) expect(`${failure.stack}`).not.toContain(content);
  });
});
