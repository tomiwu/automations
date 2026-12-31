import { createMemoryStorage } from "@automations/librus-data";
import {
  countFetches,
  fakeRuntime,
  type LedgerStore,
} from "@automations/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FAMILY_ID, testConfig } from "../test-fixtures.ts";

const entryDeps = vi.fn();
vi.mock("./common.ts", () => ({
  entryDeps,
  createTelegramMessenger: () => ({ send: async () => undefined }),
}));

const { default: scheduled } = await import("./scheduled.ts");
const { default: loginRecovery } = await import("./login-recovery.ts");

const MARKER_KEY = "librus-login-recovery";
const PORTAL = '<iframe src="https://api.librus.pl/loguj/form"></iframe>';
const timeout = () =>
  Object.assign(new Error("slow"), { name: "TimeoutError" });
const json = (body: unknown) => new Response(JSON.stringify(body));

/** A fake Librus. While `down` is true, the portal does not answer in time. */
const librus = { down: true, hosts: [] as string[] };

function respond(input: string, init?: RequestInit): Response {
  const url = new URL(input);
  librus.hosts.push(url.host);
  if (url.host === "portal.librus.pl") {
    if (librus.down) throw timeout();
    return new Response(PORTAL);
  }
  if (url.host === "api.librus.pl" && init?.method === "POST")
    return json({ status: "ok", goTo: "/landing" });
  if (url.host === "api.librus.pl") return new Response("form");
  if (url.pathname.endsWith("/Timetables")) return json({ Timetable: {} });
  if (url.pathname.endsWith("/HomeWorks")) return json({ HomeWorks: [] });
  const list = EMPTY_LISTS.find((field) => url.pathname.endsWith(`/${field}`));
  if (list) return json({ [list === "SchoolTrips" ? "Data" : list]: [] });
  return new Response("<html><body></body></html>");
}

const EMPTY_LISTS = [
  "SchoolTrips",
  "TeacherFreeDays",
  "Substitutions",
  "ParentTeacherConferences",
  "SchoolFreeDays",
  "ClassFreeDays",
];

const secrets = {
  CHILD1_LIBRUS_LOGIN: "login-value",
  CHILD1_LIBRUS_PASSWORD: "password-value",
};

function memoryStore(): LedgerStore & { data: Map<string, unknown> } {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (key) => data.get(key),
    set: async (key, value) => void data.set(key, value),
  };
}

let clock: ReturnType<typeof fakeRuntime>;
let store: ReturnType<typeof memoryStore>;
let storage: ReturnType<typeof createMemoryStorage>;
let supabaseReads: number;
let reportsAdded: number;

beforeEach(() => {
  librus.down = true;
  librus.hosts = [];
  supabaseReads = 0;
  reportsAdded = 0;
  clock = fakeRuntime({
    now: new Date("2026-01-05T04:30:00Z"),
    secrets,
    respond,
  });
  store = memoryStore();
  storage = createMemoryStorage({ configs: [testConfig()] });
  const loadConfig = storage.loadConfig.bind(storage);
  storage.loadConfig = async (familyId) => {
    supabaseReads += 1;
    return loadConfig(familyId);
  };
  const enqueue = storage.enqueueNotifications.bind(storage);
  storage.enqueueNotifications = async (entries) => {
    const added = await enqueue(entries);
    if (entries.some((entry) => entry.key.startsWith("report:"))) reportsAdded += added;
    return added;
  };
  entryDeps.mockImplementation(async () => {
    const counter = countFetches(clock.fetch);
    return {
      runtime: { ...clock, fetch: counter.fetch },
      storage,
      familyId: FAMILY_ID,
      counter,
      markerStore: store,
      sleep: async () => undefined,
    };
  });
});

const at = (time: string) => clock.setNow(new Date(`2026-01-05T${time}:00Z`));
const marker = () => {
  const raw = String(store.data.get(MARKER_KEY) ?? "");
  return raw === ""
    ? null
    : (JSON.parse(raw) as { failedAt: string; recovered: boolean });
};

describe("librus-watch login recovery", () => {
  it("stores the marker after a scheduled run with a login timeout", async () => {
    expect(await scheduled()).toMatchObject({ ok: false });
    expect(marker()).toEqual({
      failedAt: "2026-01-05T04:30:00.000Z",
      recovered: false,
    });
  });

  it("runs one pass 60 minutes later, logs in, and clears the marker", async () => {
    await scheduled();
    librus.down = false;
    at("05:30");
    const result = await loginRecovery();
    expect(result).toMatchObject({ ok: true });
    expect(result.fetches.hosts["portal.librus.pl"]).toBe(1);
    expect(marker()).toBeNull();
  });

  it("marks the recovery as done when the recovery pass times out too, and recovers only once", async () => {
    await scheduled();
    at("05:30");
    expect(await loginRecovery()).toMatchObject({ ok: false });
    expect(marker()).toEqual({
      failedAt: "2026-01-05T04:30:00.000Z",
      recovered: true,
    });
    librus.down = false;
    librus.hosts = [];
    at("05:31");
    expect(await loginRecovery()).toEqual({
      ok: true,
      fetches: { total: 0, hosts: {} },
    });
    expect(librus.hosts).toEqual([]);
  });

  it("makes no request without a marker", async () => {
    librus.down = false;
    at("05:30");
    expect(await loginRecovery()).toEqual({
      ok: true,
      fetches: { total: 0, hosts: {} },
    });
    expect(librus.hosts).toEqual([]);
    expect(supabaseReads).toBe(0);
  });

  it("makes no request with a marker that is older than 3 hours", async () => {
    await scheduled();
    librus.down = false;
    librus.hosts = [];
    at("07:31");
    await loginRecovery();
    expect(librus.hosts).toEqual([]);
    expect(supabaseReads).toBe(1);
  });

  it("leaves no marker after a scheduled run that logs in, and clears an old one", async () => {
    store.data.set(
      MARKER_KEY,
      JSON.stringify({
        failedAt: "2026-01-04T12:30:00.000Z",
        recovered: false,
      }),
    );
    librus.down = false;
    expect(await scheduled()).toMatchObject({ ok: true });
    expect(marker()).toBeNull();
  });

  it("sends the Morning report in the recovery pass when the failed run was a report run", async () => {
    await scheduled();
    librus.down = false;
    at("05:30");
    await loginRecovery();
    expect(reportsAdded).toBe(2);
  });

  it("does not queue a second Morning report when the failed run queued one", async () => {
    librus.down = false;
    await scheduled();
    expect(reportsAdded).toBe(2);
    store.data.set(
      MARKER_KEY,
      JSON.stringify({ failedAt: "2026-01-05T04:30:00.000Z", recovered: false }),
    );
    at("05:30");
    expect(await loginRecovery()).toMatchObject({ ok: true });
    expect(reportsAdded).toBe(2);
    expect(marker()).toBeNull();
  });

  it("does not send a Morning report in the recovery pass after a failed midday run", async () => {
    at("12:30");
    await scheduled();
    librus.down = false;
    at("13:30");
    await loginRecovery();
    expect(reportsAdded).toBe(0);
  });

  it("rejects input", async () => {
    await expect(loginRecovery({ a: 1 })).rejects.toThrow(
      "Unknown input key(s): a. Permitted keys: none.",
    );
  });
});
