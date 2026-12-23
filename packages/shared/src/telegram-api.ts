import type { FetchFn } from "./runtime.ts";

/** Gives the bot token at run time. On Kody it is `kodyTelegramToken` (the `credential` API). Tests use a fake. */
export type TokenSource = () => Promise<string>;

/** The Bot API URL of one method. Only the code that sends the request calls this, and never logs the result. */
export function telegramApiUrl(method: string, token: string): string {
  return `https://api.telegram.org/bot${token}/${method}`;
}

/**
 * Posts one `multipart/form-data` body to a Bot API method and returns the answer. It rejects on a fetch error, an HTTP
 * error or `ok: false`. The error text has the method and the status only, never the URL (it holds the token), the
 * caption, the file name or the bytes.
 */
export async function postTelegramMultipart(
  fetchFn: FetchFn,
  token: TokenSource,
  method: string,
  boundary: string,
  body: Uint8Array<ArrayBuffer>,
): Promise<unknown> {
  const url = telegramApiUrl(method, await token());
  const response = await fetchFn(url, { method: "POST", headers: { "content-type": `multipart/form-data; boundary=${boundary}` }, body }).catch(() => {
    throw new Error(`telegram ${method} request failed`);
  });
  const answer = (await response.json().catch(() => undefined)) as { ok?: unknown } | undefined;
  if (!response.ok || answer?.ok !== true) throw new Error(`telegram ${method} failed with status ${response.status}`);
  return answer;
}
