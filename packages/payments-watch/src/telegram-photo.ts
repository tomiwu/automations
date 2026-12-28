import { postTelegramMultipart, type FetchFn } from "@automations/shared";
import type { TelegramParams } from "./notifier.ts";

const encoder = new TextEncoder();

function textPart(boundary: string, name: string, value: unknown): string {
  const text = typeof value === "object" ? JSON.stringify(value) : String(value);
  return `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${text}\r\n`;
}

/** The `multipart/form-data` body of one `sendPhoto` call. The PNG bytes are copied unchanged. */
function sendPhotoBody(params: TelegramParams, boundary: string): Uint8Array<ArrayBuffer> {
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
 * Uploads one photo with `sendPhoto`. `fetchFn` is the `fetch` of the Kody URL credential `telegram-bot`: it holds the
 * bot URL with the token, so the code sends only the relative path `/sendPhoto` and never sees the token. It rejects on
 * a missing PNG, a failed request, an HTTP error or `ok: false`, and gives the answer of the Bot API. The error text has
 * the status only, never the caption or the bytes.
 */
export async function sendTelegramPhoto(fetchFn: FetchFn, params: TelegramParams): Promise<unknown> {
  const boundary = randomBoundary();
  return postTelegramMultipart(fetchFn, "sendPhoto", boundary, sendPhotoBody(params, boundary));
}
