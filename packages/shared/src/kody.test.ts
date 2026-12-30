import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import type { KodyCredentialClient } from "kody:runtime";
import { describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
/** The count of the next package storage `get` calls that throw the D1 overload error. */
const storageFaults = { get: 0 };
const FAKE_VALUE = "sb_secret_FAKE0123456789";
const credentialCalls: string[] = [];
const fetchCalls: Array<{ input: unknown; init: unknown }> = [];
const fakeClient: KodyCredentialClient = {
  name: "supabase",
  scope: "org",
  kind: "secret",
  hosts: ["project.example.test"],
  fetch: async (input, init) => {
    fetchCalls.push({ input, init });
    return new Response("ok");
  },
  sign: async () => ({}),
  callTool: async () => ({}),
};
let credentialAnswer: () => unknown = () => fakeClient;
vi.mock("kody:runtime", () => ({
  credential: (name: string) => {
    credentialCalls.push(name);
    return credentialAnswer();
  },
  packageContext: { appBasePath: "/apps/example" },
  packageStorage: () => ({
    get: async (key: string) => {
      if (storageFaults.get-- > 0) throw new Error("D1_ERROR: D1 DB is overloaded.");
      return store.get(key);
    },
    set: async (key: string, value: string) => void store.set(key, value),
  }),
}));

import {
  KODY_RUNTIME_EXPORTS,
  credentialFetch,
  openCredentialFetch,
  openSupabaseFetch,
  createKodyRuntime,
  kodyAppBasePath,
  kodyStorage,
  loadDeploymentConfig,
  parseDeploymentConfig,
  retryingStorage,
  saveDeploymentConfig,
  type KodyHost,
} from "./kody.ts";
import { D1_OVERLOAD_MESSAGE as D1_OVERLOAD } from "./transient-fault.test-fixtures.ts";

const credentialKey = btoa(String.fromCharCode(...new Uint8Array(32)));
const config = { supabaseUrl: "https://example.supabase.co", familyId: "00000000-0000-0000-0000-000000000001", credentialKey };
const saved = { ...config, credentialKey: "set" };

function host(): KodyHost & { logs: unknown[][] } {
  const logs: unknown[][] = [];
  return { logs, fetch: async (input) => new Response(input), log: (...args) => void logs.push(args) };
}

describe("createKodyRuntime", () => {
  it("maps fetch and log to the host and resolves credentials by name", async () => {
    const kody = host();
    const runtime = createKodyRuntime(kody, async (name) => `value of ${name}`, () => new Date("2025-01-02T00:00:00Z"));
    await expect((await runtime.fetch("abc")).text()).resolves.toBe("abc");
    await expect(runtime.secret("LOGIN")).resolves.toBe("value of LOGIN");
    expect(runtime.now().toISOString()).toBe("2025-01-02T00:00:00.000Z");
    runtime.log("error", "m");
    expect(kody.logs).toEqual([["error", "m"]]);
    expect(() => runtime.schedule({ cron: "* * * * *", timezone: "UTC" }, async () => undefined)).toThrow("kody.jobs");
  });

  it("defaults to the real clock", () => {
    expect(createKodyRuntime(host(), async () => "").now()).toBeInstanceOf(Date);
  });
});

describe("credentialFetch", () => {
  it("gives the bound fetch and the first host, and no credential value", async () => {
    fetchCalls.length = 0;
    const { fetch, defaultHost } = credentialFetch(fakeClient, "supabase");
    expect(defaultHost).toBe("project.example.test");
    await expect((await fetch("https://project.example.test/rest/v1/x", { method: "GET" })).text()).resolves.toBe("ok");
    expect(fetchCalls).toEqual([{ input: "https://project.example.test/rest/v1/x", init: { method: "GET" } }]);
  });

  it("throws with the label when the client has no fetch function (for example a string)", () => {
    for (const bad of [FAKE_VALUE, undefined, null, {}, { fetch: "no" }]) {
      const error = (() => {
        try {
          return credentialFetch(bad as never, "supabase");
        } catch (e) {
          return e as Error;
        }
      })();
      expect((error as Error).message).toBe("Kody credential supabase is not available.");
      expect(String(error)).not.toContain(FAKE_VALUE);
    }
  });

  it("has no default host when the client has no hosts", () => {
    expect(credentialFetch({ hosts: [], fetch: async () => new Response("") }, "x").defaultHost).toBeUndefined();
  });
});

describe("openSupabaseFetch", () => {
  it("opens credential(\"supabase\") of kody:runtime and gives its fetch", async () => {
    credentialCalls.length = 0;
    credentialAnswer = () => fakeClient;
    const { fetch, defaultHost } = await openSupabaseFetch();
    expect(credentialCalls).toEqual(["supabase"]);
    expect(defaultHost).toBe("project.example.test");
    await expect((await fetch("https://project.example.test/rest/v1/x")).text()).resolves.toBe("ok");
  });

  it("names the credential only when Kody fails or gives no client", async () => {
    credentialAnswer = () => {
      throw new Error(`denied ${FAKE_VALUE}`);
    };
    const failed = await openSupabaseFetch().catch((e: Error) => e);
    expect((failed as Error).message).toBe("Kody credential supabase is not available.");
    for (const bad of [undefined, "", FAKE_VALUE, 42, {}]) {
      credentialAnswer = () => bad;
      const error = await openSupabaseFetch().catch((e: Error) => e);
      expect((error as Error).message).toBe("Kody credential supabase is not available.");
      expect(String(error)).not.toContain(FAKE_VALUE);
    }
    credentialAnswer = () => fakeClient;
  });
});

describe("openCredentialFetch", () => {
  it("opens the client that the caller gives, and waits for a promise", async () => {
    const opened = await openCredentialFetch("telegram-bot", async () => fakeClient);
    expect(opened.defaultHost).toBe("project.example.test");
  });
});

describe("deployment config", () => {
  it("saves and loads through the package storage", async () => {
    store.clear();
    await expect(loadDeploymentConfig(kodyStorage())).rejects.toThrow("./configure");
    await expect(saveDeploymentConfig(kodyStorage(), { ...config, supabaseUrl: config.supabaseUrl + "/" })).resolves.toEqual(saved);
    await expect(loadDeploymentConfig(kodyStorage())).resolves.toEqual(config);
  });

  it("accepts an object that the storage returns already parsed", async () => {
    await expect(loadDeploymentConfig({ get: async () => config, set: async () => undefined })).resolves.toEqual(config);
  });

  it("accepts the optional ActiveNow cache hours", () => {
    expect(parseDeploymentConfig({ ...config, activenowCacheHours: 12 }).activenowCacheHours).toBe(12);
    expect(parseDeploymentConfig(config)).not.toHaveProperty("activenowCacheHours");
    for (const bad of [0, -1, 721, "12", Number.NaN]) {
      expect(() => parseDeploymentConfig({ ...config, activenowCacheHours: bad })).toThrow("activenowCacheHours");
    }
  });

  it("accepts the optional paymentPhotos flag", () => {
    expect(parseDeploymentConfig({ ...config, paymentPhotos: true }).paymentPhotos).toBe(true);
    expect(parseDeploymentConfig(config)).not.toHaveProperty("paymentPhotos");
    expect(() => parseDeploymentConfig({ ...config, paymentPhotos: "yes" })).toThrow("paymentPhotos");
  });

  it("accepts the optional dashboardReadJournal flag", () => {
    expect(parseDeploymentConfig({ ...config, dashboardReadJournal: true }).dashboardReadJournal).toBe(true);
    expect(parseDeploymentConfig(config)).not.toHaveProperty("dashboardReadJournal");
    expect(() => parseDeploymentConfig({ ...config, dashboardReadJournal: "yes" })).toThrow("dashboardReadJournal");
  });

  it("accepts the optional remindersEnabled flag (off when missing)", () => {
    expect(parseDeploymentConfig({ ...config, remindersEnabled: true }).remindersEnabled).toBe(true);
    expect(parseDeploymentConfig(config)).not.toHaveProperty("remindersEnabled");
    expect(() => parseDeploymentConfig({ ...config, remindersEnabled: "yes" })).toThrow("remindersEnabled");
  });

  it("accepts the optional debtAlertsEnabled flag (off when missing)", () => {
    expect(parseDeploymentConfig({ ...config, debtAlertsEnabled: true }).debtAlertsEnabled).toBe(true);
    expect(parseDeploymentConfig(config)).not.toHaveProperty("debtAlertsEnabled");
    expect(() => parseDeploymentConfig({ ...config, debtAlertsEnabled: "yes" })).toThrow("debtAlertsEnabled");
  });

  it("accepts an optional fetch reserve and rejects a bad one", () => {
    expect(parseDeploymentConfig({ ...config, fetchReserve: 200 }).fetchReserve).toBe(200);
    expect(parseDeploymentConfig({ ...config, fetchReserve: 0 }).fetchReserve).toBe(0);
    expect(parseDeploymentConfig(config)).not.toHaveProperty("fetchReserve");
    for (const bad of [-1, 2501, 1.5, "150"]) {
      expect(() => parseDeploymentConfig({ ...config, fetchReserve: bad })).toThrow("fetchReserve");
    }
  });

  it("rejects bad input", () => {
    expect(() => parseDeploymentConfig(null)).toThrow("object");
    expect(() => parseDeploymentConfig([])).toThrow("object");
    expect(() => parseDeploymentConfig({ ...config, extra: 1 })).toThrow("Unknown config keys: extra");
    expect(() => parseDeploymentConfig({ ...config, extra: 1 })).toThrow("Permitted keys: supabaseUrl, familyId, credentialKey, activenowCacheHours");
    expect(() => parseDeploymentConfig({ ...config, supabaseUrl: "http://x" })).toThrow("supabaseUrl");
    expect(() => parseDeploymentConfig({ ...config, supabaseUrl: "https://x/rest/v1" })).toThrow("supabaseUrl");
    expect(() => parseDeploymentConfig({ ...config, familyId: "a b" })).toThrow("familyId");
    expect(() => parseDeploymentConfig({ supabaseUrl: config.supabaseUrl })).toThrow("familyId");
    expect(() => parseDeploymentConfig({ ...config, credentialKey: "short" })).toThrow("credentialKey");
  });
});

describe("retryingStorage", () => {
  function flaky(failures: { get?: Error[]; set?: Error[] }) {
    const data = new Map<string, string>();
    const calls = { get: 0, set: 0 };
    const inner = {
      get: async (key: string) => {
        const error = failures.get?.[calls.get++];
        if (error) throw error;
        return data.get(key);
      },
      set: async (key: string, value: string) => {
        const error = failures.set?.[calls.set++];
        if (error) throw error;
        data.set(key, value);
      },
    };
    const logs: string[] = [];
    const delays: number[] = [];
    const wrapped = retryingStorage(inner, { sleep: async (ms) => void delays.push(ms), log: (level, message) => void logs.push(`${level} ${message}`) });
    return { wrapped, calls, data, logs, delays };
  }

  it("retries a get after the D1 overload error and logs one warn line", async () => {
    const { wrapped, calls, data, logs } = flaky({ get: [new Error(D1_OVERLOAD)] });
    data.set("key-1", "value-1");
    expect(await wrapped.get("key-1")).toBe("value-1");
    expect(calls.get).toBe(2);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^warn retry package storage get attempt=1\/3 error=D1Overload/);
  });

  it("retries a set after the D1 overload error and saves the value one time", async () => {
    const { wrapped, calls, data, logs } = flaky({ set: [new Error(D1_OVERLOAD), new Error(D1_OVERLOAD)] });
    await wrapped.set("key-1", "value-1");
    expect(calls.set).toBe(3);
    expect(data.get("key-1")).toBe("value-1");
    expect(logs).toHaveLength(2);
    expect(logs.join("\n")).not.toContain("key-1");
    expect(logs.join("\n")).not.toContain("value-1");
  });

  it("gives up after 3 attempts and does not retry another error", async () => {
    const down = flaky({ get: [new Error(D1_OVERLOAD), new Error(D1_OVERLOAD), new Error(D1_OVERLOAD)] });
    await expect(down.wrapped.get("key-1")).rejects.toThrow("D1_ERROR");
    expect(down.calls.get).toBe(3);
    const broken = flaky({ set: [new Error("D1_ERROR: no such table: kv")] });
    await expect(broken.wrapped.set("key-1", "value-1")).rejects.toThrow("no such table");
    expect(broken.calls.set).toBe(1);
  });

  it("is what kodyStorage gives: the package storage retries a transient error", async () => {
    const realSetTimeout = globalThis.setTimeout;
    vi.stubGlobal("setTimeout", (callback: () => void) => realSetTimeout(callback, 0));
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    store.set("config-key", "kept");
    storageFaults.get = 1;
    expect(await kodyStorage().get("config-key")).toBe("kept");
    expect(log).toHaveBeenCalledWith(expect.stringMatching(/^\[warn\] retry package storage get attempt=1\/3 error=D1Overload/));
    log.mockRestore();
    vi.unstubAllGlobals();
  });
});

describe("kodyAppBasePath", () => {
  it("gives the mount path of the package app", () => {
    expect(kodyAppBasePath()).toBe("/apps/example");
  });
});

describe("kody:runtime imports", () => {
  const root = resolve(__dirname, "../../..");
  const files = (dir: string): string[] =>
    readdirSync(dir).flatMap((name) => {
      const path = join(dir, name);
      if (name === "node_modules" || name === "coverage") return [];
      return statSync(path).isDirectory() ? files(path) : path.endsWith(".ts") ? [path] : [];
    });

  it("use only names that kody:runtime really exports", () => {
    const allowed = new Set<string>(KODY_RUNTIME_EXPORTS);
    const used: string[] = [];
    for (const file of files(join(root, "packages"))) {
      if (file.endsWith(".test.ts")) continue;
      const source = readFileSync(file, "utf8");
      for (const match of source.matchAll(/import\s+([^;]*?)\s+from\s+["']kody:runtime["']/g)) {
        const clause = match[1] ?? "";
        if (/^\*\s+as\s/.test(clause)) used.push(`${file}: namespace import`);
        for (const name of clause.match(/\{([^}]*)\}/)?.[1]?.split(",") ?? []) {
          const imported = name.trim().replace(/^type\s+/, "").split(/\s+as\s+/)[0] ?? "";
          if (imported && !allowed.has(imported)) used.push(`${file}: ${imported}`);
        }
      }
      for (const match of source.matchAll(/export\s+(?:const|function)\s+(\w+)/g)) {
        if (file.endsWith("kody-runtime.d.ts") && !allowed.has(match[1] ?? "")) used.push(`${file}: declares ${match[1]}`);
      }
    }
    expect(used).toEqual([]);
  });

  it("are imported only by kody.ts and by the two entry files that open the telegram-bot credential", () => {
    const importers = files(join(root, "packages"))
      .filter((file) => !file.endsWith(".test.ts") && !file.endsWith("kody-runtime.d.ts"))
      .filter((file) => /from\s+["']kody:runtime["']/.test(readFileSync(file, "utf8")))
      .map((file) => file.slice(root.length + 1));
    expect(importers).toEqual(["packages/librus-watch/src/entry/common.ts", "packages/payments-watch/src/entry/common.ts", "packages/shared/src/kody.ts"]);
  });

  it("name packageStorage only in kody.ts, so no package can bypass the retry wrapper", () => {
    const users = [...files(join(root, "packages")), ...files(join(root, "tools"))]
      .filter((file) => !file.endsWith(".test.ts") && !file.endsWith("kody-runtime.d.ts"))
      .filter((file) => /\bpackageStorage\b/.test(readFileSync(file, "utf8")))
      .map((file) => file.slice(root.length + 1));
    expect(users).toEqual(["packages/shared/src/kody.ts"]);
  });

  it("have no executable secret placeholder in the code of the packages", () => {
    const withPlaceholder = files(join(root, "packages"))
      .filter((file) => !file.endsWith(".test.ts") && !file.endsWith("test-fixtures.ts") && !file.endsWith(".d.ts"))
      .filter((file) => readFileSync(file, "utf8").split("\n").some((line) => !/^\s*(\*|\/\/|\/\*)/.test(line) && /\{\{secret:/.test(line)))
      .map((file) => file.slice(root.length + 1));
    expect(withPlaceholder).toEqual([]);
  });

  it("build no secret placeholder at runtime (Kody requires literal names)", () => {
    const computed = files(join(root, "packages"))
      .filter((file) => !file.endsWith(".test.ts"))
      .filter((file) => /\{\{secret:\$\{|["'`]\{\{secret:["'`]\s*\+/.test(readFileSync(file, "utf8")));
    expect(computed).toEqual([]);
  });
});
