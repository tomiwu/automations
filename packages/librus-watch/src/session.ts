import type { Account, FetchFn, Runtime } from "@automations/shared";
import { formBody, withTransientRetry } from "@automations/shared";
import type { AttachmentFile } from "./types.ts";

const USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";
const PORTAL_URL = "https://portal.librus.pl/rodzina/synergia/loguj";
const PORTAL_REFERER = "https://portal.librus.pl/rodzina";
const API_ORIGIN = "https://api.librus.pl";
const MAX_REDIRECTS = 12;

/** Default time limit of one Librus request, in milliseconds. */
export const LIBRUS_TIMEOUT_MS = 25_000;

/** A Librus request that got no answer in time. */
export class LibrusTimeoutError extends Error {
  override name = "LibrusTimeoutError";
}

/** The most login attempts of one session: the first one and one retry after a timeout. */
export const LOGIN_ATTEMPTS = 2;
/** The wait before the second login attempt, in milliseconds (before the jitter). */
export const LOGIN_RETRY_DELAY_MS = 2_000;

export interface SessionOptions {
  timeoutMs?: number;
  /**
   * Called before the second login attempt. It returns false to skip the retry, for example when the fetch budget is
   * below the reserve. Without it the retry is always allowed.
   */
  allowLoginRetry?: () => boolean | Promise<boolean>;
  /** The wait between two login attempts. Tests replace it, so they do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

interface Cookie {
  key: string;
  value: string;
  expired: boolean;
}

interface RequestOptions {
  method?: string;
  body?: string;
  headers?: Record<string, string>;
}

function attributesOf(parts: string[]): Record<string, string> {
  const attributes: Record<string, string> = {};
  for (const part of parts) {
    const [name = "", ...value] = part.split("=");
    attributes[name.trim().toLowerCase()] = value.join("=").trim();
  }
  return attributes;
}

function parseSetCookie(header: string, host: string): Cookie {
  const [pair = "", ...rest] = header.split(";");
  const index = pair.indexOf("=");
  const attributes = attributesOf(rest);
  const domain = (attributes.domain ?? host).replace(/^\./, "");
  const value = pair.slice(index + 1);
  const expired = value === "deleted" || value === "" || attributes["max-age"] === "0";
  return { key: `${domain}|${attributes.path ?? "/"}|${pair.slice(0, index).trim()}`, value, expired };
}

/** A cookie jar keyed by domain, path and name. Librus sets one cookie name twice with different paths. */
class CookieJar {
  private cookies = new Map<string, string>();

  store(response: Response, host: string): void {
    for (const header of response.headers.getSetCookie()) {
      const cookie = parseSetCookie(header, host);
      if (cookie.expired) this.cookies.delete(cookie.key);
      else this.cookies.set(cookie.key, cookie.value);
    }
  }

  header(host: string, path: string): string {
    return [...this.cookies]
      .map(([key, value]) => ({ parts: key.split("|"), value }))
      .filter(({ parts }) => {
        const [domain = "", cookiePath = "/"] = parts;
        return (host === domain || host.endsWith(`.${domain}`)) && path.startsWith(cookiePath);
      })
      .map(({ parts, value }) => `${parts[2]}=${value}`)
      .join("; ");
  }
}

/** The anti-bot header of the login form: each character of a random number and the time, shifted by 20. */
function banner(random: number, now: number): string {
  const shift = (text: string) => [...text].map((c) => String.fromCharCode(c.charCodeAt(0) + 20)).join("");
  return `${shift(random.toString())}_${shift(now.toString())}`;
}

/** A logged-in HTTP session with Librus. The secrets come from the Runtime and are never logged. */
export class LibrusSession {
  private jar = new CookieJar();
  private readonly fetchFn: FetchFn;
  private readonly timeoutMs: number;
  private loginAttempts = 0;

  constructor(
    private readonly runtime: Runtime,
    private readonly account: Pick<Account, "origin" | "login_secret" | "password_secret">,
    private readonly options: SessionOptions = {},
  ) {
    this.fetchFn = runtime.fetch;
    this.timeoutMs = options.timeoutMs ?? LIBRUS_TIMEOUT_MS;
  }

  private async send(url: string, options: RequestOptions): Promise<Response> {
    const target = new URL(url);
    const response = await this.fetchFn(url, {
      method: options.method ?? "GET",
      body: options.body,
      redirect: "manual",
      signal: AbortSignal.timeout(this.timeoutMs),
      headers: {
        cookie: this.jar.header(target.host, target.pathname),
        "user-agent": USER_AGENT,
        "accept-language": "pl-PL,pl;q=0.9",
        accept: "text/html,application/xhtml+xml,*/*",
        ...options.headers,
      },
    }).catch((error: unknown) => {
      const name = (error as { name?: unknown } | null)?.name;
      if (name === "TimeoutError" || name === "AbortError") {
        throw new LibrusTimeoutError(`Librus: ${target.host}${target.pathname} timed out`);
      }
      throw error;
    });
    this.jar.store(response, target.host);
    return response;
  }

  /** Sends a request and follows redirects by hand, so each hop stores its cookies. */
  private async request(url: string, options: RequestOptions = {}): Promise<{ response: Response; url: string }> {
    let current = url;
    let next = options;
    for (let hop = 0; hop < MAX_REDIRECTS; hop += 1) {
      const response = await this.send(current, next);
      const location = response.headers.get("location");
      if (!(response.status >= 300 && response.status < 400 && location)) return { response, url: current };
      current = new URL(location, current).toString();
      next = { headers: options.headers };
    }
    throw new Error("Librus: too many redirects");
  }

  private async loginFormUrl(): Promise<string> {
    const portal = await this.request(PORTAL_URL, { headers: { referer: PORTAL_REFERER } });
    const source = loginIframeSource(await portal.response.text());
    if (!source) throw new Error("Librus: login iframe not found (portal changed?)");
    return (await this.request(source, { headers: { referer: "https://portal.librus.pl/" } })).url;
  }

  private async loginBody(): Promise<string> {
    const login = await this.runtime.secret(this.account.login_secret);
    const pass = await this.runtime.secret(this.account.password_secret);
    return formBody({ action: "login", login, pass });
  }

  private async submitLogin(formUrl: string): Promise<string> {
    const post = await this.request(formUrl, {
      method: "POST",
      headers: {
        referer: formUrl,
        origin: API_ORIGIN,
        "content-type": "application/x-www-form-urlencoded; charset=UTF-8",
        "x-requested-with": "XMLHttpRequest",
        accept: "application/json",
        "x-baner": banner(Math.random(), this.runtime.now().getTime()),
      },
      body: await this.loginBody(),
    });
    return landingUrl(await post.response.text(), post.response.status, formUrl);
  }

  private async loginOnce(): Promise<void> {
    this.loginAttempts += 1;
    this.jar = new CookieJar();
    const formUrl = await this.loginFormUrl();
    const landing = await this.submitLogin(formUrl);
    await this.request(landing, { headers: { referer: formUrl } });
  }

  /** True after a `LibrusTimeoutError` while the session has a login attempt left and the caller allows the retry. */
  private async retryLogin(error: unknown): Promise<boolean> {
    if (!(error instanceof LibrusTimeoutError) || this.loginAttempts >= LOGIN_ATTEMPTS) return false;
    return (await this.options.allowLoginRetry?.()) ?? true;
  }

  /**
   * Logs in. After a Librus timeout it tries the full login one more time after a backoff: at most 2 attempts for each
   * session. Any other error is final. Each request of the retry goes through the counted fetch of the Runtime.
   */
  async login(): Promise<void> {
    await withTransientRetry(() => this.loginOnce(), {
      name: "librus login",
      attempts: LOGIN_ATTEMPTS,
      baseDelayMs: LOGIN_RETRY_DELAY_MS,
      isTransient: (error) => this.retryLogin(error),
      sleep: this.options.sleep,
      log: (level, message) => this.runtime.log(level, message),
    });
  }

  /** Returns the HTML of a Synergia page. It throws when the session is not logged in. */
  async page(path: string): Promise<string> {
    const { response } = await this.request(new URL(path, this.account.origin).toString());
    const html = await response.text();
    if (/Brak dostępu/.test(html)) throw new Error("Librus: no access (session not logged in)");
    return html;
  }

  /**
   * Downloads one message attachment on the same session. `/wiadomosci/pobierz_zalacznik/<m>/<f>` redirects to a
   * "Pobieranie plików" page at `https://sandbox.librus.pl/GetFile/<key>`; the file itself is at `<that page>/get`.
   * A body over `maxBytes` is refused by its Content-Length before it is read.
   */
  async attachment(path: string, options: { referer?: string; maxBytes?: number } = {}): Promise<AttachmentFile> {
    const headers = options.referer ? { referer: new URL(options.referer, this.account.origin).toString() } : undefined;
    const first = await this.request(new URL(path, this.account.origin).toString(), { headers });
    return readFile(await this.followGetFilePage(first), options.maxBytes ?? Number.POSITIVE_INFINITY);
  }

  /** On the GetFile page, the file is one more GET at `<page>/get`. Any other answer is the file answer itself. */
  private async followGetFilePage({ response, url }: { response: Response; url: string }): Promise<Response> {
    if (!GET_FILE_PAGE.test(new URL(url).pathname) || response.headers.has("content-disposition")) return response;
    await response.text();
    return (await this.request(`${url.replace(/\/$/, "")}/get`)).response;
  }

  /** Returns the text of a Librus JSON API answer on the same login session. */
  async json(path: string): Promise<string> {
    const url = new URL(`/gateway/api/2.0/${path}`, this.account.origin).toString();
    const { response } = await this.request(url, { headers: { accept: "application/json" } });
    const text = await response.text();
    if (/Brak dostępu/.test(text)) throw new Error("Librus: no access (session not logged in)");
    if (!/^\s*[{[]/.test(text)) throw new Error(`Librus: unexpected response (HTTP ${response.status})`);
    return text;
  }
}

const GET_FILE_PAGE = /^\/GetFile\/[^/]+\/?$/;

function isHtml(response: Response): boolean {
  return /^text\/html/i.test(response.headers.get("content-type") ?? "");
}

function checkFileResponse(response: Response, maxBytes: number): void {
  if (!response.ok) throw new Error(`Librus: attachment download failed (HTTP ${response.status})`);
  if (isHtml(response)) throw new Error("Librus: attachment download returned a page, not a file");
  if (Number(response.headers.get("content-length")) > maxBytes) throw new Error("Librus: attachment over the size limit");
}

/** Reads the file answer: the bytes, and the name from Content-Disposition. The body is not read when it is refused. */
async function readFile(response: Response, maxBytes: number): Promise<AttachmentFile> {
  try {
    checkFileResponse(response, maxBytes);
  } catch (error) {
    await response.body?.cancel().catch(() => {});
    throw error;
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  if (bytes.byteLength === 0) throw new Error("Librus: attachment download failed (empty file)");
  return { bytes, fileName: dispositionFileName(response.headers.get("content-disposition")) };
}

/** The file name of a Content-Disposition header: `filename*=UTF-8''...` first, then `filename="..."`. */
export function dispositionFileName(header: string | null): string | undefined {
  const extended = header?.match(/filename\*\s*=\s*utf-8''([^;]+)/i)?.[1];
  const name = extended ? decodedOrRaw(extended.trim()) : header?.match(/filename\s*=\s*"?([^";]*)"?/i)?.[1];
  return name?.trim() || undefined;
}

function decodedOrRaw(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Finds the login iframe of the portal page: the old one has an id, the newer one is told by its src. */
export function loginIframeSource(html: string): string | undefined {
  for (const [tag] of html.matchAll(/<iframe\b[^>]*>/g)) {
    const src = tag.match(/\ssrc="([^"]+)"/)?.[1];
    if (src && (/id="caLoginIframe"/.test(tag) || /\/loguj\//.test(src))) return src.replaceAll("&amp;", "&");
  }
  return portalConfigLoginUrl(html);
}

/** The portal is a JS app since 2026-11: the login URL is in `window.__PORTAL_CONFIG__`. The JS bundle does not run. */
function portalConfigLoginUrl(html: string): string | undefined {
  const url = html.match(/"VITE_SYNERGIA_LOGIN_URL_FAMILY"\s*:\s*"([^"]+)"/)?.[1]?.replaceAll("\\/", "/");
  return url && /^https:\/\/[a-z0-9.-]+\.librus\.pl\/loguj\//.test(url) ? url : undefined;
}

/** Reads the answer of the login form. It returns the landing URL, or throws. */
export function landingUrl(text: string, status: number, formUrl: string): string {
  let reply: { status?: string; goTo?: string };
  try {
    reply = JSON.parse(text) as typeof reply;
  } catch {
    throw new Error(`Librus: unexpected login response (HTTP ${status})`);
  }
  if (reply.status !== "ok" || !reply.goTo) throw new Error("Librus: login rejected (check credentials)");
  return new URL(reply.goTo, formUrl).toString();
}
