import type { FetchFn } from "@automations/shared";
import type { TelegramParams } from "./notifier.ts";

/**
 * The bot token as a Kody secret placeholder in the URL path. Kody fills it at the network boundary for the approved
 * host. The code never sees the value. The `./request` export of the `@tomiwu/telegram` package takes JSON params
 * only, so a PNG upload cannot go through it (#190).
 */
export const SEND_PHOTO_URL = "https://api.telegram.org/bot{{secret:TELEGRAM_BOT_TOKEN}}/sendPhoto";

const encoder = new TextEncoder();

function textPart(boundary: string, name: string, value: unknown): string {
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${text}\r\n`;
}

/** The `multipart/form-data` body of one `sendPhoto` call. The PNG bytes are copied unchanged. */
export function sendPhotoBody(params: TelegramParams, boundary: string): Uint8Array<ArrayBuffer> {
  const { photo, ...fields } = params;
  if (!(photo instanceof Uint8Array)) throw new Error("telegram sendPhoto: photo bytes are required");
  const head = encoder.encode(
    Object.entries(fields).map(([name, value]) => textPart(boundary, name, value)).join("") +
      `--${boundary}\r\nContent-Disposition: form-data; name="photo"; filename="qr.png"\r\nContent-Type: image/png\r\n\r\n`,
  );
  const tail = encoder.encode(`\r\n--${boundary}--\r\n`);
  const body = new Uint8Array(new ArrayBuffer(head.byteLength + photo.byteLength + tail.byteLength));
  body.set(head, 0);
  body.set(photo, head.byteLength);
  body.set(tail, head.byteLength + photo.byteLength);
  return body;
}

function randomBoundary(): string {
  const bytes = globalThis.crypto.getRandomValues(new Uint8Array(12));
  return `payments-watch-${[...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * Uploads one photo with `sendPhoto`. It rejects on a missing PNG, an HTTP error or `ok: false`, and gives the answer
 * of the Bot API. The error text has the status only, never the URL, the caption or the bytes.
 */
export async function sendTelegramPhoto(fetchFn: FetchFn, params: TelegramParams, boundary = randomBoundary()): Promise<unknown> {
  const response = await fetchFn(SEND_PHOTO_URL, {
    method: "POST",
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
    body: sendPhotoBody(params, boundary),
  });
  const answer = (await response.json().catch(() => undefined)) as { ok?: unknown } | undefined;
  if (!response.ok || answer?.ok !== true) throw new Error(`telegram sendPhoto failed with status ${response.status}`);
  return answer;
}
