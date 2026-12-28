import type { TelegramUpdateInput } from "../input-contracts.ts";
import { handleTelegramUpdate } from "../telegram-update.ts";
import { updateDeps } from "./common.ts";

/**
 * Accepts one Telegram update and handles the Paid and Skip buttons of the payment messages.
 * Kody calls this from the `telegram-update` webhook. Do not call it as a live test.
 *
 * Input: a Telegram update object, or the webhook envelope `{ webhook, request }`. The code does not check a key
 * list: an input that is not a payment callback is ignored.
 *
 * @param input - The webhook envelope or a Telegram update object.
 * @returns `{ ok: true }`. An update that is not a payment callback is ignored.
 *
 * @example
 * import onUpdate from "kody:@tomiwu/payments-watch/telegram-update";
 * await onUpdate({ update_id: 1, callback_query: { id: "1", data: "pay:example:paid" } });
 */
export default async function telegramUpdate(input: TelegramUpdateInput): Promise<{ ok: true }> {
  await handleTelegramUpdate(await updateDeps(), input);
  return { ok: true };
}
