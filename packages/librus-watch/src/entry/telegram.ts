import { kodyHost } from "@automations/shared/kody";
import forwardPayment from "kody:@tomiwu/payments-watch/telegram-update";
import type { TelegramWebhookInput } from "../input-contracts.ts";
import { handleTelegramWebhook } from "../telegram-router.ts";

/**
 * Receives the Telegram updates of the bot. Kody calls this from the `telegram` webhook. Do not call it as a live test.
 * A `pay:` button press goes unchanged to `kody:@tomiwu/payments-watch/telegram-update`, which stores Paid or Skip with
 * its own credentials. Every other update is ignored and gives one log line without its content.
 *
 * Input: a Telegram update object, or the webhook envelope `{ webhook, request }`. The code checks no key list.
 *
 * @param input - The webhook envelope or a Telegram update object.
 * @returns `{ ok: true }`. It rejects when the forward to `payments-watch` fails.
 *
 * @example
 * import onUpdate from "kody:@tomiwu/librus-watch/telegram";
 * await onUpdate({ update_id: 1, message: {} });
 */
export default async function telegram(input: TelegramWebhookInput): Promise<{ ok: true }> {
  return handleTelegramWebhook({ forwardPayment, log: (message) => kodyHost.log("info", message) }, input);
}
