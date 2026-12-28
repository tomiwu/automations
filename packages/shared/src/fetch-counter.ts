import type { FetchFn } from "./runtime.ts";

/** How many outbound fetches a run made, in total and for each host. */
export interface FetchCount {
  total: number;
  hosts: Record<string, number>;
}

export interface FetchCounter {
  /** Counts each call, then calls the wrapped fetch. A failed call counts too. */
  fetch: FetchFn;
  count(): FetchCount;
  /**
   * Counts the calls of another fetch (for example the fetch of a Kody credential) in this counter. A relative URL
   * (such as `/sendDocument`) counts for `defaultHost`, or for `unknown` when there is none.
   */
  wrap(fetchFn: FetchFn, defaultHost?: string): FetchFn;
}

function hostOf(input: string, defaultHost: string): string {
  if (input.startsWith("/")) return defaultHost;
  try {
    return new URL(input).host || "unknown";
  } catch {
    return "unknown";
  }
}

/** Wraps a fetch and counts the calls for each host. One counter is for one run. */
export function countFetches(wrapped: FetchFn): FetchCounter {
  const hosts: Record<string, number> = {};
  let total = 0;
  const wrap = (fetchFn: FetchFn, defaultHost = "unknown"): FetchFn => (input, init) => {
    const host = hostOf(input, defaultHost);
    hosts[host] = (hosts[host] ?? 0) + 1;
    total += 1;
    return fetchFn(input, init);
  };
  return { fetch: wrap(wrapped), wrap, count: () => ({ total, hosts: { ...hosts } }) };
}

/** Returns the log line of a count: `fetches total=N host=n ...`. The hosts are in alphabetical order. */
export function formatFetchCount({ total, hosts }: FetchCount): string {
  const parts = Object.keys(hosts)
    .sort()
    .map((host) => `${host}=${hosts[host]}`);
  return ["fetches", `total=${total}`, ...parts].join(" ");
}
