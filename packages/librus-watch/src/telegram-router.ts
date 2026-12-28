import { routeTelegramUpdate, type TelegramUpdate } from "./telegram-update.ts";

export interface WebhookDeps {
  /** Calls the `payments-watch` export `telegram-update` with the unchanged update. It is the only writer of Payment decisions. */
  forwardPayment(update: TelegramUpdate): Promise<unknown>;
  log(message: string): void;
}

type Fields = Record<string, unknown>;

function asRecord(value: unknown): Fields | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  return value as Fields;
}

function isUpdate(value: Fields | undefined): value is TelegramUpdate {
  return value !== undefined && typeof value.update_id === "number";
}

/** The update of a webhook envelope `{ webhook, request: { json } }`, or a bare update object. */
function updateOf(raw: unknown): TelegramUpdate | undefined {
  const record = asRecord(raw);
  const body = record && "request" in record ? asRecord(asRecord(record.request)?.json) : record;
  return isUpdate(body) ? body : undefined;
}

/** A failed forward gives a fixed message: the update has chat data, so the error never repeats it. */
async function forward(deps: WebhookDeps, update: TelegramUpdate): Promise<void> {
  try {
    await deps.forwardPayment(update);
  } catch {
    throw new Error("The payment callback was not delivered to payments-watch.");
  }
}

/**
 * Handles one Telegram webhook call. A `pay:` callback goes unchanged to `payments-watch`. Every other update stays
 * here and only gives a log line without the content of the update. Rejects when the forward fails, so that Kody
 * records a failed delivery.
 */
export async function handleTelegramWebhook(deps: WebhookDeps, raw: unknown): Promise<{ ok: true }> {
  const update = updateOf(raw);
  if (!update) {
    deps.log("Update ignored: the input is not a Telegram update.");
    return { ok: true };
  }
  await routeTelegramUpdate(update, {
    payment: (routed) => forward(deps, routed),
    other: async () => deps.log("Update ignored: it is not a payment callback."),
  });
  return { ok: true };
}
