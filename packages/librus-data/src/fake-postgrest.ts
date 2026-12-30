import { randomUUID } from "node:crypto";
import type { Config } from "@automations/shared";
import type { Fee } from "./storage.ts";

type Row = Record<string, unknown>;
type Predicate = (row: Row) => boolean;

const DAY_MS = 86_400_000;
const CONTROL_PARAMS = new Set(["select", "order", "on_conflict", "limit"]);
const PRIMARY_KEYS: Record<string, readonly string[]> = {
  items: ["family_id", "watcher", "id"],
  outbox: ["key"],
  payments: ["fee_id", "month"],
  journal_events: ["family_id", "stream", "seq"],
  item_details: ["family_id", "scope", "source_id", "content_hash"],
};

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

/** Reads `("a","b")` or `(a,b)`: a quoted value may hold commas, quotes and backslashes. */
function inPredicate(column: string, operand: string): Predicate {
  const members = operand.slice(1, -1).match(/"(?:[^"\\]|\\.)*"|[^,]+/g) ?? [];
  const values = members.map((member) => member.replace(/^"|"$/g, "").replace(/\\(.)/g, "$1"));
  return (row) => values.includes(String(row[column]));
}

const compare = (column: string, operand: string, test: (a: string, b: string) => boolean): Predicate => (row) =>
  typeof row[column] === "string" && test(row[column] as string, operand);

const DATE_SHAPE = /^\d{4}-\d{2}-\d{2}$/;

/** Like Postgres `date`: a `YYYY-MM-DD` operand that is not a real day (for example `2026-11-31`) is a 400. */
function checkDate(operand: string): string {
  if (DATE_SHAPE.test(operand) && new Date(`${operand}T00:00:00Z`).toISOString().slice(0, 10) !== operand) {
    throw new FakeBadRequest(`date/time field value out of range: "${operand}"`);
  }
  return operand;
}

/** A filter that Postgres would reject with 400. */
class FakeBadRequest extends Error {}

const OPERATORS: Record<string, (column: string, operand: string) => Predicate> = {
  eq: (column, operand) => (row) => String(row[column]) === operand,
  is: (column) => (row) => row[column] === null,
  in: inPredicate,
  not: (column, operand) => {
    const inner = predicateFor(column, operand);
    return (row) => !inner(row);
  },
  gte: (column, operand) => compare(column, checkDate(operand), (a, b) => a >= b),
  lte: (column, operand) => compare(column, checkDate(operand), (a, b) => a <= b),
  lt: (column, operand) => compare(column, checkDate(operand), (a, b) => a < b),
};

function predicateFor(column: string, filter: string): Predicate {
  const dot = filter.indexOf(".");
  const build = OPERATORS[filter.slice(0, dot)];
  if (!build) throw new Error(`Filter ${filter} is not supported`);
  return build(column, filter.slice(dot + 1));
}

const DEPTH_CHANGE: Record<string, number> = { "(": 1, ")": -1 };

/** Splits `a,and(b,c),d` at the commas that are not inside brackets. */
function splitTerms(text: string): string[] {
  const terms: string[] = [];
  let depth = 0;
  let start = 0;
  [...text].forEach((char, index) => {
    depth += DEPTH_CHANGE[char] ?? 0;
    if (char === "," && depth === 0) {
      terms.push(text.slice(start, index));
      start = index + 1;
    }
  });
  return [...terms, text.slice(start)];
}

/** One term of `or=(...)` or `and(...)`: `and(...)`, `or(...)` or `<column>.<operator>.<operand>`. */
function termPredicate(term: string): Predicate {
  const group = /^(and|or)\((.*)\)$/.exec(term);
  if (group) return groupPredicate(group[1] as "and" | "or", group[2] ?? "");
  const dot = term.indexOf(".");
  return predicateFor(term.slice(0, dot), term.slice(dot + 1));
}

function groupPredicate(kind: "and" | "or", body: string): Predicate {
  const parts = splitTerms(body).map(termPredicate);
  return (row) => (kind === "and" ? parts.every((part) => part(row)) : parts.some((part) => part(row)));
}

/** A query parameter: `or=(...)` and `and=(...)` are groups, other names are columns. */
const paramPredicate = (name: string, value: string): Predicate =>
  name === "or" || name === "and" ? termPredicate(name + value) : predicateFor(name, value);

function predicatesOf(params: URLSearchParams): Predicate[] {
  return [...params].filter(([name]) => !CONTROL_PARAMS.has(name)).map(([name, value]) => paramPredicate(name, value));
}

function compareColumn(a: Row, b: Row, term: string): number {
  const [column = "", direction] = term.split(".");
  const left = a[column];
  const right = b[column];
  const order =
    typeof left === "number" && typeof right === "number" ? left - right : String(left).localeCompare(String(right));
  return direction === "desc" ? -order : order;
}

function sortRows(rows: Row[], order: string | null): Row[] {
  if (!order) return rows;
  const terms = order.split(",");
  return [...rows].sort((a, b) => terms.reduce((result, term) => result || compareColumn(a, b, term), 0));
}

/** The last event of each stream, as the view `journal_heads` gives it. */
function headsOf(events: Row[]): Row[] {
  const last = new Map<string, Row>();
  for (const event of events) {
    const slot = JSON.stringify([event.family_id, event.stream]);
    const head = last.get(slot);
    if (!head || Number(head.seq) < Number(event.seq)) last.set(slot, event);
  }
  return [...last.values()];
}

class DuplicateKeyError extends Error {}

/** A fault that the fake serves in place of a normal answer. */
export interface FakeFault {
  /** The HTTP method of the requests that the fault hits. */
  method: "GET" | "POST" | "PATCH" | "DELETE";
  /** The table of the requests that the fault hits. Without it, every table. */
  table?: string;
  /** The HTTP status of the fault answer. The default is 503. */
  status?: number;
  /** `network`: the fetch rejects with a network `TypeError`, with no answer. It replaces the status. */
  kind?: "status" | "network";
  /** True: the fake applies the request first, then loses the answer (the write is saved, the caller sees the fault). */
  applied?: boolean;
  /** How many requests the fault hits. The default is 1. */
  times?: number;
}

/** A fake of the PostgREST API of Supabase. It keeps the tables in memory and uses no network. */
export interface FakePostgrest {
  fetch: (input: string, init?: RequestInit) => Promise<Response>;
  /** Every request that the fake received. */
  requests: { method: string; url: string; headers: Headers }[];
  seedConfig(config: Config): void;
  seedFee(fee: Fee): void;
  advanceDays(days: number): void;
  /** Makes the next matching requests fail (see `FakeFault`). Each fault is used up after its `times`. */
  inject(fault: FakeFault): void;
  /** The faults that the fake served so far. */
  faultsServed(): number;
}

/**
 * `auth: "bearer"` (default) wants the key in `apikey` and in `authorization: Bearer`. `auth: "apikey-only"` is the
 * Supabase rule for a secret key (`sb_secret_...`): the key is in `apikey` and any `authorization` header is refused
 * (a secret key in `Bearer` fails the JWT check).
 */
export function createFakePostgrest(startTime: Date, expectedKey: string, auth: "bearer" | "apikey-only" = "bearer"): FakePostgrest {
  let current = startTime;
  const tables = new Map<string, Row[]>();
  const requests: FakePostgrest["requests"] = [];
  const faults: { fault: FakeFault; left: number }[] = [];
  let served = 0;
  const takeFault = (method: string, name: string): FakeFault | undefined => {
    const entry = faults.find(({ fault, left }) => left > 0 && fault.method === method && (fault.table ?? name) === name);
    if (!entry) return undefined;
    entry.left -= 1;
    served += 1;
    return entry.fault;
  };
  const table = (name: string): Row[] => {
    const rows = tables.get(name) ?? [];
    tables.set(name, rows);
    return rows;
  };

  const defaultsOf = (name: string): Row => {
    const time = current.toISOString();
    if (name === "payments") {
      const empty = { notified_at: null, reminded_at: null, decided_at: null, decided_by: null, refund_check_at: null };
      return { id: randomUUID(), status: "pending", created_at: time, ...empty };
    }
    if (name === "journal_events") return { recorded_at: time };
    return { queued_at: time, delivered_at: null, message_id: null, first_seen: time, kind: "text", storage_path: null, file_name: null };
  };

  const insert = (name: string, body: Row[], ignoreDuplicates: boolean): Row[] => {
    const keys = PRIMARY_KEYS[name] ?? [];
    const rows = table(name);
    const added: Row[] = [];
    for (const row of body) {
      const same = (other: Row): boolean => keys.length > 0 && keys.every((key) => other[key] === row[key]);
      if (rows.some(same) || added.some(same)) {
        if (!ignoreDuplicates) throw new DuplicateKeyError("duplicate key");
        continue;
      }
      added.push({ ...defaultsOf(name), ...row });
    }
    rows.push(...added);
    return added;
  };

  const EMBEDS: Record<string, readonly string[]> = { families: ["children", "accounts", "activities", "recipients"] };

  /** Supports the embedded selects of a Family: `children(*)` adds the rows whose `family_id` is the ID. */
  const embed = (rows: Row[], name: string, select: string | null): Row[] => {
    const wanted = (EMBEDS[name] ?? []).filter((child) => select?.includes(`${child}(*)`));
    return rows.map((row) => {
      const copy = { ...row };
      for (const child of wanted) copy[child] = table(child).filter((other) => other.family_id === row.id);
      return copy;
    });
  };

  const handle = (method: string, name: string, params: URLSearchParams, init?: RequestInit): Response => {
    const matches = predicatesOf(params);
    const source = name === "journal_heads" ? headsOf(table("journal_events")) : table(name);
    const selected = source.filter((row) => matches.every((test) => test(row)));
    const prefer = new Headers(init?.headers).get("prefer") ?? "";
    if (method === "GET") return json(embed(sortRows(selected, params.get("order")), name, params.get("select")));
    if (method === "POST") {
      const added = insert(name, JSON.parse(String(init?.body)) as Row[], prefer.includes("ignore-duplicates"));
      return prefer.includes("return=representation") ? json(added, 201) : new Response(null, { status: 201 });
    }
    if (method === "PATCH") {
      selected.forEach((row) => Object.assign(row, JSON.parse(String(init?.body))));
      return prefer.includes("return=representation") ? json(selected) : new Response(null, { status: 204 });
    }
    const rows = table(name);
    tables.set(name, rows.filter((row) => !selected.includes(row)));
    return prefer.includes("return=representation") ? json(selected) : new Response(null, { status: 204 });
  };

  return {
    requests,
    fetch: async (input, init) => {
      const url = new URL(input);
      const method = init?.method ?? "GET";
      const headers = new Headers(init?.headers);
      requests.push({ method, url: input, headers });
      const authorization = auth === "bearer" ? headers.get("authorization") === `Bearer ${expectedKey}` : !headers.has("authorization");
      if (headers.get("apikey") !== expectedKey || !authorization) {
        return json({ message: "Invalid API key" }, 401);
      }
      const name = url.pathname.replace("/rest/v1/", "");
      try {
        const fault = takeFault(method, name);
        if (fault?.applied) handle(method, name, url.searchParams, init);
        if (fault?.kind === "network") throw new TypeError("fetch failed");
        if (fault) return json({ message: "Service unavailable" }, fault.status ?? 503);
        return handle(method, name, url.searchParams, init);
      } catch (error) {
        if (error instanceof DuplicateKeyError) return json({ code: "23505", message: error.message }, 409);
        if (error instanceof FakeBadRequest) return json({ code: "22008", message: error.message }, 400);
        throw error;
      }
    },
    seedConfig: (config) => {
      const withTime = (rows: readonly object[]): Row[] =>
        rows.map((row) => {
          const copy: Row = { ...row };
          if (typeof copy.start_time === "string") copy.start_time = `${copy.start_time}:00`;
          if (typeof copy.end_time === "string") copy.end_time = `${copy.end_time}:00`;
          return copy;
        });
      table("families").push({ ...config.family });
      table("children").push(...withTime(config.children));
      table("accounts").push(...withTime(config.accounts));
      table("activities").push(...withTime(config.activities));
      table("recipients").push(...withTime(config.recipients));
    },
    seedFee: (fee) => {
      table("fees").push({
        id: fee.id,
        family_id: fee.familyId,
        child_id: fee.childId,
        organizer: fee.organizer,
        recipient_name: fee.recipientName,
        nip: fee.nip,
        account: fee.account,
        title: fee.title,
        payer_id: fee.payerId ?? null,
        exact_title: fee.exactTitle ?? false,
        due_day: fee.dueDay,
        notify_day: fee.notifyDay,
        reminder_day: fee.reminderDay,
        amounts: fee.amounts,
        source_url: fee.sourceUrl,
        account_id: fee.accountId,
        enabled: fee.enabled,
      });
    },
    advanceDays: (days) => {
      current = new Date(current.getTime() + days * DAY_MS);
    },
    inject: (fault) => void faults.push({ fault, left: fault.times ?? 1 }),
    faultsServed: () => served,
  };
}
