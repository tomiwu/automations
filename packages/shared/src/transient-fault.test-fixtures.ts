import { existsSync, readFileSync, writeFileSync } from "node:fs";

/** The D1 error that Kody gave on 2026-12-29 and 2026-12-30. */
export const D1_OVERLOAD_MESSAGE = "D1_ERROR: D1 DB is overloaded. Too many resources consumed within a 10 second window.";

/** Where `FAULT_DEMO=1` writes the run summary of the fault-injection tests. */
export const FAULT_DEMO_FILE = "/tmp/transient-retry-demo.json";

export interface FlakyPackageStorage {
  /** What the fake `kody:runtime` returns as the package storage. All its results share one data map and one counter. */
  open(): { get(key: string): Promise<unknown>; set(key: string, value: string): Promise<unknown> };
  data: Map<string, string>;
  /** How many calls of `get` and `set` arrived, the failed ones included. */
  calls: { get: number; set: number };
}

/** A fake package storage that throws the D1 overload error on the first `get` and on the first `set`. */
export function flakyPackageStorage(initial: Record<string, string>, faults: { get: number; set: number }): FlakyPackageStorage {
  const data = new Map(Object.entries(initial));
  const calls = { get: 0, set: 0 };
  const open = () => ({
    get: async (key: string) => {
      calls.get += 1;
      if (calls.get <= faults.get) throw new Error(D1_OVERLOAD_MESSAGE);
      return data.get(key);
    },
    set: async (key: string, value: string) => {
      calls.set += 1;
      if (calls.set <= faults.set) throw new Error(D1_OVERLOAD_MESSAGE);
      data.set(key, value);
    },
  });
  return { open, data, calls };
}

/** The Journal events of a fake Supabase, without the times. It reads through the fetch of the fake. */
export async function journalSummary(fetchFn: (input: string, init?: RequestInit) => Promise<Response>, apikey: string): Promise<string[]> {
  const response = await fetchFn("https://example.supabase.co/rest/v1/journal_events?order=stream.asc,seq.asc", { headers: { apikey } });
  const rows = (await response.json()) as { stream: string; seq: number; event_type: string; content_hash: string }[];
  return rows.map((row) => `${row.stream}#${row.seq} ${row.event_type} ${row.content_hash.slice(0, 12)}`);
}

/** The events that appear twice: the same stream, event type and content hash. A correct append has none. */
export function duplicateEvents(summary: readonly string[]): string[] {
  const seen = new Set<string>();
  const twice: string[] = [];
  for (const line of summary) {
    const key = line.replace(/#\d+/, "");
    if (seen.has(key)) twice.push(line);
    seen.add(key);
  }
  return twice;
}

/** The count of the requests to a fake Supabase by method and table, for example `GET families`. */
export function requestCounts(requests: readonly { method: string; url: string }[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { method, url } of requests) {
    const key = `${method} ${new URL(url).pathname.replace("/rest/v1/", "")}`;
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** The count of each retry line by operation name, from the `warn` lines of a run. */
export function retriesByOperation(lines: readonly string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const line of lines) {
    const name = /retry (.+?) attempt=/.exec(line)?.[1];
    if (name) counts[name] = (counts[name] ?? 0) + 1;
  }
  return counts;
}

/** With `FAULT_DEMO=1`, adds the summary of one package to `/tmp/transient-retry-demo.json`. Otherwise it does nothing. */
export function recordFaultDemo(packageName: string, summary: unknown): void {
  if (process.env.FAULT_DEMO !== "1") return;
  const current = existsSync(FAULT_DEMO_FILE) ? (JSON.parse(readFileSync(FAULT_DEMO_FILE, "utf8")) as Record<string, unknown>) : {};
  writeFileSync(FAULT_DEMO_FILE, `${JSON.stringify({ ...current, [packageName]: summary }, null, 2)}\n`);
}
