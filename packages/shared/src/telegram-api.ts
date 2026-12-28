import type { FetchFn } from "./runtime.ts";

/**
 * Posts one `multipart/form-data` body to a Bot API method and returns the answer. `fetchFn` is the `fetch` of the
 * Kody URL credential `telegram-bot`: it holds `https://api.telegram.org/bot<token>` and adds the relative path
 * `/<method>` to it. The code never sees the token. It rejects on a fetch error, an HTTP error or `ok: false`. The error
 * text has the method and the status only, never the caption, the file name or the bytes.
 */
export async function postTelegramMultipart(
  fetchFn: FetchFn,
  method: string,
  boundary: string,
  body: Uint8Array<ArrayBuffer>,
): Promise<unknown> {
  const response = await fetchFn(`/${method}`, { method: "POST", headers: { "content-type": `multipart/form-data; boundary=${boundary}` }, body }).catch(() => {
    throw new Error(`telegram ${method} request failed`);
  });
  const answer = (await response.json().catch(() => undefined)) as { ok?: unknown } | undefined;
  if (!response.ok || answer?.ok !== true) throw new Error(`telegram ${method} failed with status ${response.status}`);
  return answer;
}
