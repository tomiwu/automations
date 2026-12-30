import { HttpStatusError, withTransientRetry, type Config, type FetchFn, type LogLevel, type Runtime } from "@automations/shared";
import { supabaseAuthHeaders } from "./supabase-auth.ts";
import { appendItemEvents, DETAIL_BATCH_SIZE, detailsFromJournal, uniqueDetails } from "./details.ts";
import type { Fee, JournalEvent, JournalFilter, NewJournalEvent, NewItemDetail, NewNotification, NewPayment, OutboxEntry, OutboxKind, Payment, StorageAdapter, StoredItem } from "./storage.ts";

const DAY_MS = 86_400_000;
const JSON_HEADERS = { "content-type": "application/json" };
const INSERT_NEW = "resolution=ignore-duplicates,return=representation";

type Row = Record<string, unknown>;

export interface SupabaseStorageOptions {
  /** The project URL, for example `https://<project-ref>.supabase.co`. */
  url: string;
  /**
   * The key for the headers `apikey` and `authorization: Bearer`. Leave it out in Kody mode: then `fetch` is the fetch
   * of the Kody credential `supabase`, which adds the `apikey` header. The code sets no auth header.
   */
  key?: string;
  fetch: FetchFn;
  now?: () => Date;
  /** Gets the `warn` line of each retry of a transient fault (HTTP 429, 502, 503, 504, a timeout or a network error). */
  log?: (level: LogLevel, message: string) => void;
  /** The wait between two attempts. Tests replace it, so they do not wait. */
  sleep?: (ms: number) => Promise<void>;
}

export interface SupabaseStorage extends StorageAdapter {
  /** Reads one row. It keeps the free Supabase project awake. */
  keepalive(): Promise<void>;
}

/** Makes a PostgREST filter such as `family_id=eq.<value>`. */
function filter(column: string, operator: string, value: string): string {
  return `${column}=${operator}.${encodeURIComponent(value)}`;
}

function toItem(row: Row): StoredItem {
  return {
    familyId: String(row.family_id),
    watcher: String(row.watcher),
    id: String(row.id),
    firstSeen: new Date(String(row.first_seen)),
  };
}

/** Supabase Storage answers 409, or 400 with `statusCode: "409"`, when the object exists already. */
async function isDuplicateUpload(response: Response): Promise<boolean> {
  if (response.status === 409) return true;
  if (response.status !== 400) return false;
  const body = (await response.json().catch(() => undefined)) as { statusCode?: unknown } | undefined;
  return String(body?.statusCode) === "409";
}

const outboxKind = (value: unknown): OutboxKind => (value === "document" ? "document" : "text");
const optionalString = (value: unknown): string | undefined => (value === null || value === undefined ? undefined : String(value));
const nullableDate = (value: unknown): Date | null => (value === null ? null : new Date(String(value)));
const nullableNumber = (value: unknown): number | null => (value === null || value === undefined ? null : Number(value));

function toEntry(row: Row): OutboxEntry {
  return {
    key: String(row.key),
    familyId: String(row.family_id),
    chatId: String(row.chat_id),
    kind: outboxKind(row.kind),
    text: String(row.text),
    storagePath: optionalString(row.storage_path),
    fileName: optionalString(row.file_name),
    queuedAt: new Date(String(row.queued_at)),
    deliveredAt: nullableDate(row.delivered_at),
    messageId: nullableNumber(row.message_id),
  };
}

function toFee(row: Row): Fee {
  return {
    id: String(row.id),
    familyId: String(row.family_id),
    childId: String(row.child_id),
    organizer: String(row.organizer),
    recipientName: String(row.recipient_name),
    nip: row.nip === null ? null : String(row.nip),
    account: String(row.account),
    title: String(row.title),
    payerId: row.payer_id == null ? null : String(row.payer_id),
    exactTitle: row.exact_title === true,
    dueDay: Number(row.due_day),
    notifyDay: Number(row.notify_day),
    reminderDay: Number(row.reminder_day),
    amounts: row.amounts as Record<string, number>,
    sourceUrl: row.source_url === null ? null : String(row.source_url),
    accountId: row.account_id === null ? null : String(row.account_id),
    enabled: Boolean(row.enabled),
  };
}

const orNull = (value: unknown): string | null => (value === null ? null : String(value));

function toDetailRow(detail: NewItemDetail, hash: string): Row {
  return {
    family_id: detail.familyId,
    scope: detail.scope,
    kind: detail.kind,
    child_id: detail.childId,
    source_id: detail.sourceId,
    content_hash: hash,
    date: detail.date,
    start_time: detail.startTime,
    end_time: detail.endTime,
    title: detail.title,
    text: detail.text,
    sender: detail.sender,
    subject: detail.subject,
    category: detail.category,
    source_updated_at: detail.sourceUpdatedAt?.toISOString() ?? null,
  };
}

function toJournalRow(event: NewJournalEvent): Row {
  return {
    family_id: event.familyId,
    child_id: event.childId,
    stream: event.stream,
    seq: event.seq,
    kind: event.kind,
    day: event.day,
    event_type: event.eventType,
    payload: event.payload,
    content_hash: event.contentHash,
    source: event.source,
  };
}

function toJournalEvent(row: Row): JournalEvent {
  return {
    familyId: String(row.family_id),
    childId: String(row.child_id),
    stream: String(row.stream),
    seq: Number(row.seq),
    kind: row.kind as JournalEvent["kind"],
    day: orNull(row.day),
    eventType: String(row.event_type),
    payload: row.payload as Record<string, unknown>,
    contentHash: String(row.content_hash),
    source: String(row.source),
    recordedAt: new Date(String(row.recorded_at)),
  };
}

/** A PostgREST list such as `("a","b")`, URL-encoded. */
const inList = (values: readonly string[]): string =>
  encodeURIComponent(`(${values.map((value) => `"${value.replace(/(["\\])/g, "\\$1")}"`).join(",")})`);

/** The day bounds of a filter: operator and day, in the order `gte`, `lte`, `lt`. */
function dayBounds(where: JournalFilter): [string, string][] {
  const bounds: [string, string | undefined][] = [["gte", where.from], ["lte", where.to], ["lt", where.before]];
  return bounds.flatMap(([operator, day]) => (day === undefined ? [] : [[operator, encodeURIComponent(day)] as [string, string]]));
}

/**
 * The day filter. By default each bound is one `day=<op>.<day>` parameter, so an event with no day does not match.
 * With `includeNoDay` it is one `or=(and(<bounds>),day.is.null)` parameter: the same request, the same fetch count.
 */
function dayParts(where: JournalFilter): string[] {
  const bounds = dayBounds(where);
  if (bounds.length === 0) return [];
  if (where.includeNoDay !== true) return bounds.map(([operator, day]) => `day=${operator}.${day}`);
  const terms = bounds.map(([operator, day]) => `day.${operator}.${day}`).join(",");
  return [`or=(and(${terms}),day.is.null)`];
}

function journalQuery(familyId: string, where: JournalFilter): string[] {
  const optional: [string | undefined, string][] = [
    [where.childId, "child_id=eq."],
    [where.since?.toISOString(), "recorded_at=gte."],
  ];
  const parts = optional.flatMap(([value, prefix]) => (value === undefined ? [] : [prefix + encodeURIComponent(value)]));
  if (where.kinds !== undefined) parts.push(`kind=in.${inList(where.kinds)}`);
  return [filter("family_id", "eq", familyId), ...dayParts(where), ...parts];
}

/** The streams of a filter in groups of at most `DETAIL_BATCH_SIZE`. One group with no stream filter if unset. */
function streamGroups(streams: readonly string[] | undefined): (readonly string[] | undefined)[] {
  if (streams === undefined) return [undefined];
  const groups: string[][] = [];
  for (let start = 0; start < streams.length; start += DETAIL_BATCH_SIZE) groups.push(streams.slice(start, start + DETAIL_BATCH_SIZE));
  return groups;
}

const toDate = (value: unknown): Date | null => (value === null ? null : new Date(String(value)));

function toPayment(row: Row): Payment {
  return {
    id: String(row.id),
    familyId: String(row.family_id),
    feeId: String(row.fee_id),
    month: String(row.month),
    amount: Number(row.amount),
    amountSource: row.amount_source as Payment["amountSource"],
    status: row.status as Payment["status"],
    notifiedAt: toDate(row.notified_at),
    remindedAt: toDate(row.reminded_at),
    decidedAt: toDate(row.decided_at),
    decidedBy: row.decided_by === null ? null : String(row.decided_by),
    refundCheckAt: toDate(row.refund_check_at),
    createdAt: new Date(String(row.created_at)),
  };
}

function toPaymentRow(payment: NewPayment): Row {
  return {
    family_id: payment.familyId,
    fee_id: payment.feeId,
    month: payment.month,
    amount: payment.amount,
    amount_source: payment.amountSource,
  };
}

/** PostgREST returns times as "HH:MM:SS". The config uses "HH:MM". */
function toActivity(row: Row): Row {
  return { ...row, start_time: String(row.start_time).slice(0, 5), end_time: String(row.end_time).slice(0, 5) };
}

const isConflict = (error: unknown): boolean => error instanceof HttpStatusError && error.status === 409;

type HeadFields = Pick<NewJournalEvent, "familyId" | "stream" | "seq" | "contentHash">;

const headKey = (event: HeadFields): string => `${event.familyId}|${event.stream}|${event.seq}|${event.contentHash}`;

/** The last event of each stream in a batch of events. */
function lastOfEachStream(events: readonly NewJournalEvent[]): NewJournalEvent[] {
  const last = new Map<string, NewJournalEvent>();
  for (const event of events) {
    const key = `${event.familyId}|${event.stream}`;
    if ((last.get(key)?.seq ?? -Infinity) < event.seq) last.set(key, event);
  }
  return [...last.values()];
}

/**
 * True when the heads show a batch of events as saved: in each stream, the head has the seq and the content hash of the
 * last event of the batch. One request saves a batch as a whole, so this is true only when an earlier attempt saved it.
 */
async function headsShowBatch(storage: StorageAdapter, events: readonly NewJournalEvent[]): Promise<boolean> {
  const last = lastOfEachStream(events);
  const families = [...new Set(last.map((event) => event.familyId))];
  const streamsOf = (familyId: string) => last.filter((event) => event.familyId === familyId).map((event) => event.stream);
  const heads = await Promise.all(families.map((familyId) => storage.listHeads(familyId, { streams: streamsOf(familyId) })));
  const saved = new Set(heads.flat().map(headKey));
  return last.every((event) => saved.has(headKey(event)));
}

/** StorageAdapter on top of the PostgREST API of Supabase. It uses plain fetch. */
export function createSupabaseStorage(options: SupabaseStorageOptions): SupabaseStorage {
  const base = `${options.url.replace(/\/+$/, "")}/rest/v1`;
  const now = options.now ?? (() => new Date());
  const auth = supabaseAuthHeaders(options.key);
  const headers = (extra: Record<string, string> = {}): Record<string, string> => ({ ...auth, ...extra });

  /** Patches the Payments that match the query. Returns true if a row changed. */
  async function patchPayment(query: string, body: Record<string, unknown>): Promise<boolean> {
    const init = { headers: headers({ ...JSON_HEADERS, prefer: "return=representation" }), body: JSON.stringify(body) };
    return ((await (await request("PATCH", "payments", query, init)).json()) as Row[]).length > 0;
  }

  async function request(method: string, table: string, query: string, init: RequestInit = {}): Promise<Response> {
    const response = await options.fetch(`${base}/${table}?${query}`, { ...init, method });
    if (!response.ok) {
      throw new HttpStatusError(`Supabase ${method} ${table} failed: ${response.status} ${await response.text()}`, response.status);
    }
    return response;
  }

  /** Runs a read or an idempotent write again after a transient fault. Each attempt is one fetch of `options.fetch`. */
  function retried<T>(name: string, operation: (attempt: number) => Promise<T>): Promise<T> {
    return withTransientRetry(operation, { name, log: options.log, sleep: options.sleep });
  }

  const select = async (table: string, query: string): Promise<Row[]> =>
    retried(`supabase GET ${table}`, async () => (await (await request("GET", table, query, { headers: headers() })).json()) as Row[]);

  /**
   * Inserts rows and returns the rows that are new. The `on_conflict` key with `ignore-duplicates` makes a retry safe: a
   * row that an earlier attempt saved is skipped. After such a retry the answer lists only the rows that the last attempt added.
   */
  async function insertNew(table: string, conflict: string, rows: Row[]): Promise<Row[]> {
    const init = { headers: headers({ ...JSON_HEADERS, prefer: INSERT_NEW }), body: JSON.stringify(rows) };
    return retried(`supabase POST ${table}`, async () => (await (await request("POST", table, `on_conflict=${conflict}`, init)).json()) as Row[]);
  }

  /**
   * Appends one batch of Journal events. After a transient fault the retry may meet a conflict, because the first attempt
   * saved the batch and only the answer got lost. If the heads show the last event of each stream (same seq and content
   * hash), the batch is saved. Any other conflict is an error, as before. A batch is never appended twice.
   */
  async function appendBatch(events: NewJournalEvent[]): Promise<void> {
    const init = { headers: headers({ ...JSON_HEADERS, prefer: "return=minimal" }), body: JSON.stringify(events.map(toJournalRow)) };
    await retried("supabase POST journal_events", async (attempt) => {
      try {
        await request("POST", "journal_events", "", init);
      } catch (error) {
        if (attempt === 1 || !isConflict(error) || !(await headsShowBatch(storage, events))) throw error;
      }
    });
  }

  async function readJournal(table: string, order: string, familyId: string, where: JournalFilter): Promise<JournalEvent[]> {
    if (where.kinds?.length === 0) return [];
    const rows: JournalEvent[] = [];
    for (const group of streamGroups(where.streams)) {
      const parts = journalQuery(familyId, where);
      if (group !== undefined) parts.push(`stream=in.${inList(group)}`);
      rows.push(...(await select(table, `${parts.join("&")}&order=${order}`)).map(toJournalEvent));
    }
    return rows;
  }

  const itemQuery = (familyId: string, watcher: string): string =>
    `${filter("family_id", "eq", familyId)}&${filter("watcher", "eq", watcher)}&order=first_seen.asc`;

  const listItems = async (familyId: string, watcher: string): Promise<StoredItem[]> =>
    (await select("items", itemQuery(familyId, watcher))).map(toItem);

  /** One request: the Family with its Children, Accounts, Activities and Recipients embedded. */
  async function loadConfig(familyId: string): Promise<Config> {
    const embed = "select=*,children(*),accounts(*),activities(*),recipients(*)";
    const family = (await select("families", `${embed}&${filter("id", "eq", familyId)}`))[0];
    if (!family) throw new Error(`Family ${familyId} has no config`);
    const { children, accounts, activities, recipients, ...own } = family;
    return {
      family: own,
      children,
      accounts,
      activities: ((activities as Row[] | undefined) ?? []).map(toActivity),
      recipients,
    } as unknown as Config;
  }

  const outboxRow = (entry: NewNotification): Row => ({
    key: entry.key,
    family_id: entry.familyId,
    chat_id: entry.chatId,
    kind: entry.kind ?? "text",
    text: entry.text,
    storage_path: entry.storagePath ?? null,
    file_name: entry.fileName ?? null,
  });

  const BUCKET = "librus-attachments";

  async function upsertPayment(payment: NewPayment): Promise<Payment> {
    const [added] = await insertNew("payments", "fee_id,month", [toPaymentRow(payment)]);
    if (added) return toPayment(added);
    const query = `${filter("fee_id", "eq", payment.feeId)}&${filter("month", "eq", payment.month)}`;
    const [existing] = await select("payments", query);
    if (!existing) throw new Error(`Payment ${payment.feeId} ${payment.month} was not saved`);
    return toPayment(existing);
  }

  const storage: SupabaseStorage = {
    keepalive: async () => {
      await select("families", "select=id&limit=1");
    },
    knownItemIds: async (familyId, watcher) => new Set((await listItems(familyId, watcher)).map((item) => item.id)),
    listItems,
    recordItems: async (familyId, watcher, ids) => {
      const unique = [...new Set(ids)];
      if (unique.length === 0) return 0;
      const rows = unique.map((id) => ({ family_id: familyId, watcher, id }));
      return (await insertNew("items", "family_id,watcher,id", rows)).length;
    },
    recordDetails: async (rows) => {
      const unique = await uniqueDetails(rows);
      let added = 0;
      for (let start = 0; start < unique.length; start += DETAIL_BATCH_SIZE) {
        const batch = unique.slice(start, start + DETAIL_BATCH_SIZE).map(({ row, hash }) => toDetailRow(row, hash));
        added += (await insertNew("item_details", "family_id,scope,source_id,content_hash", batch)).length;
      }
      await appendItemEvents(storage, rows);
      return added;
    },
    listDetails: async (familyId, where = {}) => detailsFromJournal(storage, familyId, where),
    appendEvents: async (events) => {
      for (let start = 0; start < events.length; start += DETAIL_BATCH_SIZE) await appendBatch(events.slice(start, start + DETAIL_BATCH_SIZE));
      return events.length;
    },
    listHeads: async (familyId, where = {}) => readJournal("journal_heads", "stream.asc", familyId, where),
    listEvents: async (familyId, where = {}) => readJournal("journal_events", "stream.asc,seq.asc", familyId, where),
    enqueueNotification: async (entry: NewNotification) => (await insertNew("outbox", "key", [outboxRow(entry)])).length > 0,
    enqueueNotifications: async (entries) => {
      const unique = [...new Map(entries.map((entry) => [entry.key, entry])).values()];
      if (unique.length === 0) return 0;
      return (await insertNew("outbox", "key", unique.map(outboxRow))).length;
    },
    pendingNotifications: async (familyId) =>
      (await select("outbox", `${filter("family_id", "eq", familyId)}&delivered_at=is.null&order=queued_at.asc`)).map(
        toEntry,
      ),
    markDelivered: async (key) => {
      const init = { headers: headers(JSON_HEADERS), body: JSON.stringify({ delivered_at: now().toISOString() }) };
      await request("PATCH", "outbox", `${filter("key", "eq", key)}&delivered_at=is.null`, init);
    },
    recordMessageId: async (key, messageId) => {
      const init = { headers: headers(JSON_HEADERS), body: JSON.stringify({ message_id: messageId }) };
      await request("PATCH", "outbox", filter("key", "eq", key), init);
    },
    sentMessages: async (familyId) =>
      (await select("outbox", `${filter("family_id", "eq", familyId)}&message_id=not.is.null&order=queued_at.asc`)).map(toEntry),
    markDeliveredMany: async (keys) => {
      if (keys.length === 0) return;
      const list = keys.map((key) => `"${key.replace(/(["\\])/g, "\\$1")}"`).join(",");
      const init = { headers: headers(JSON_HEADERS), body: JSON.stringify({ delivered_at: now().toISOString() }) };
      await request("PATCH", "outbox", `key=in.(${encodeURIComponent(list)})&delivered_at=is.null`, init);
    },
    putAttachment: async (path, bytes, contentType) => {
      const target = `${options.url}/storage/v1/object/${BUCKET}/${path}`;
      const response = await options.fetch(target, {
        method: "POST",
        headers: { ...auth, "content-type": contentType },
        body: new Uint8Array(bytes),
      });
      // No upsert (the watcher may not overwrite or delete). A file stored by an earlier, unfinished run is kept.
      if (!response.ok && !(await isDuplicateUpload(response))) throw new Error(`Supabase attachment upload failed: ${response.status}`);
    },
    getAttachment: async (path) => {
      const target = `${options.url}/storage/v1/object/${BUCKET}/${path}`;
      return retried("supabase GET attachment", async () => {
        const response = await options.fetch(target, { headers: auth });
        if (!response.ok) throw new HttpStatusError(`Supabase attachment read failed: ${response.status}`, response.status);
        return new Uint8Array(await response.arrayBuffer());
      });
    },
    loadConfig,
    listFees: async (familyId) => (await select("fees", filter("family_id", "eq", familyId))).map(toFee),
    upsertPayment,
    listPayments: async (familyId) =>
      (await select("payments", `${filter("family_id", "eq", familyId)}&order=created_at.asc`)).map(toPayment),
    updatePendingAmount: async (id, amount, amountSource) =>
      patchPayment(`${filter("id", "eq", id)}&status=eq.pending`, {
        amount,
        amount_source: amountSource,
      }),
    markPaymentSent: async (id, which, at) => {
      const column = which === "notified" ? "notified_at" : "reminded_at";
      const query = `${filter("id", "eq", id)}&status=eq.pending&${column}=is.null`;
      return patchPayment(query, { [column]: at.toISOString() });
    },
    setPaymentStatus: async (id, status, decidedBy) => {
      const body = JSON.stringify({ status, decided_by: decidedBy, decided_at: now().toISOString() });
      const init = { headers: headers({ ...JSON_HEADERS, prefer: "return=representation" }), body };
      const query = `${filter("id", "eq", id)}&status=eq.pending`;
      return ((await (await request("PATCH", "payments", query, init)).json()) as Row[]).length > 0;
    },
    cancelPendingPayment: async (id) => {
      const init = { headers: headers({ ...JSON_HEADERS, prefer: "return=representation" }), body: JSON.stringify({ status: "cancelled" }) };
      const query = `${filter("id", "eq", id)}&status=eq.pending`;
      return ((await (await request("PATCH", "payments", query, init)).json()) as Row[]).length > 0;
    },
    flagRefundCheck: async (id, at) =>
      patchPayment(`${filter("id", "eq", id)}&status=eq.paid&refund_check_at=is.null`, { refund_check_at: at.toISOString() }),
    reopenCancelledPayment: async (id) => {
      const init = { headers: headers({ ...JSON_HEADERS, prefer: "return=representation" }), body: JSON.stringify({ status: "pending" }) };
      const query = `${filter("id", "eq", id)}&status=eq.cancelled`;
      return ((await (await request("PATCH", "payments", query, init)).json()) as Row[]).length > 0;
    },
  };
  return storage;
}

/**
 * Creates the storage with the secret `SUPABASE_KEY` (key mode, for `admin-cli` and local runs; Kody mode uses `{ url, fetch }`). The project URL is plain config: pass it, or it is read from
 * the secret `SUPABASE_URL` (local runs only; on Kody a secret cannot be part of a URL).
 */
export async function supabaseStorageFromRuntime(runtime: Runtime, url?: string): Promise<SupabaseStorage> {
  return createSupabaseStorage({
    url: url ?? (await runtime.secret("SUPABASE_URL")),
    key: await runtime.secret("SUPABASE_KEY"),
    fetch: runtime.fetch,
    now: () => runtime.now(),
  });
}
