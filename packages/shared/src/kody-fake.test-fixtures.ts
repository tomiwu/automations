import type { FetchFn } from "./runtime.ts";

/** What the fake client needs. `inject` is what Kody adds to the request (for a Key credential: the `apikey` header). */
export interface FakeKodyCredentialOptions {
  hosts: string[];
  inject: Record<string, string>;
  upstream: FetchFn;
  kind?: "secret" | "url";
  /** For a URL credential: the stored base URL. The fake appends the relative path to it, as the Kody gateway does. */
  baseUrl?: string;
}

/** The shape of `KodyCredentialClient` of `kody:runtime` that the fake models. */
export interface FakeKodyCredential {
  readonly name: string;
  readonly scope: "org";
  readonly kind: "secret" | "url";
  readonly hosts: ReadonlyArray<string>;
  /** The headers that the package code set on each request, in lower case. The credential-bound fetch received them. */
  readonly codeHeaders: string[][];
  fetch(input: string, init?: RequestInit): Promise<Response>;
  sign(): Promise<never>;
  callTool(): Promise<never>;
}

/** Header names that the code may not set on a request to Supabase in Kody mode (case-insensitive). */
export const SUPABASE_AUTH_HEADERS = ["apikey", "authorization"] as const;

/** The lower case names of the headers in a request init. */
export function headerNames(init: RequestInit | undefined): string[] {
  const names: string[] = [];
  new Headers(init?.headers).forEach((_value, name) => names.push(name));
  return names;
}

/**
 * A fake of the client that `credential(...)` of Kody gives. Its `fetch` is bound to the credential: it adds the
 * `inject` headers, keeps the headers of the code (a Key credential does not remove them), and calls the upstream.
 * A URL credential adds the relative path to the stored base URL. The code never sees the value.
 */
export function fakeKodyCredential(options: FakeKodyCredentialOptions): FakeKodyCredential {
  const codeHeaders: string[][] = [];
  const unsupported = async (): Promise<never> => {
    throw new Error("not modeled");
  };
  return {
    name: "fake",
    scope: "org",
    kind: options.kind ?? "secret",
    hosts: options.hosts,
    codeHeaders,
    sign: unsupported,
    callTool: unsupported,
    fetch: (input, init) => {
      codeHeaders.push(headerNames(init));
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(options.inject)) headers.set(name, value);
      const target = options.baseUrl !== undefined && input.startsWith("/") ? `${options.baseUrl}${input}` : input;
      return options.upstream(target, { ...init, headers });
    },
  };
}
