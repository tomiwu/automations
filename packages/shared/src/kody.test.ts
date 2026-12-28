import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";

const store = new Map<string, string>();
const credentialCalls: string[] = [];
let credentialAnswer: (name: string) => unknown = () => undefined;
vi.mock("kody:runtime", () => ({
  credential: async (name: string) => {
    credentialCalls.push(name);
    return credentialAnswer(name);
  },
  packageContext: { appBasePath: "/apps/example" },
  packageStorage: () => ({
    get: async (key: string) => store.get(key),
    set: async (key: string, value: string) => void store.set(key, value),
  }),
}));

import {
  KODY_RUNTIME_EXPORTS,
  SUPABASE_API_KEY_MISSING,
  createKodyRuntime,
  credentialFetch,
  kodyAppBasePath,
  kodyStorage,
  loadDeploymentConfig,
  openSupabase,
  openSupabaseFetch,
  parseDeploymentConfig,
  saveDeploymentConfig,
  type KodyHost,
} from "./kody.ts";

const FAKE_VALUE = "FAKE_CREDENTIAL_VALUE_0123456789";
const PUBLIC_KEY = "sb_publishable_FAKE0123456789abcdef";

/** A fake `KodyCredentialClient`. `fetch` records each call. It never holds a value. */
function fakeClient(hosts: string[] = ["example.supabase.co"]) {
  const calls: { input: string; init?: RequestInit }[] = [];
  return {
    calls,
    client: {
      name: "fake",
      scope: "org" as const,
      kind: "secret" as const,
      hosts,
      fetch: async (input: string | URL, init?: RequestInit) => {
        calls.push({ input: String(input), init });
        return new Response("ok");
      },
      sign: async () => undefined,
      callTool: async () => undefined,
    },
  };
}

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
  it("returns a fetch that calls the client, and the first host", async () => {
    const { client, calls } = fakeClient(["api.telegram.org", "other.example.org"]);
    const result = credentialFetch(client, "telegram-bot");
    expect(result.defaultHost).toBe("api.telegram.org");
    await result.fetch("/sendPhoto", { method: "POST" });
    expect(calls).toEqual([{ input: "/sendPhoto", init: { method: "POST" } }]);
  });

  it("has no default host when the client has no hosts", () => {
    expect(credentialFetch(fakeClient([]).client, "x").defaultHost).toBeUndefined();
  });

  it("refuses a value that is not a client, with the label only", () => {
    for (const bad of [undefined, null, FAKE_VALUE, 42, { fetch: FAKE_VALUE }, {}]) {
      const error = (() => {
        try {
          credentialFetch(bad as never, "supabase");
        } catch (e) {
          return e as Error;
        }
      })();
      expect(error?.message).toBe("Kody credential supabase is not available.");
      expect(String(error)).not.toContain(FAKE_VALUE);
    }
  });
});

describe("openSupabaseFetch and openSupabase", () => {
  const stored = { supabaseUrl: "https://example.supabase.co", supabaseApiKey: PUBLIC_KEY };

  it("opens credential(\"supabase\") one time and sends each request through it", async () => {
    const { client, calls } = fakeClient();
    credentialCalls.length = 0;
    credentialAnswer = () => client;
    const supabase = await openSupabase(stored);
    await supabase.fetch("https://example.supabase.co/rest/v1/items");
    await supabase.fetch("https://example.supabase.co/rest/v1/outbox");
    expect(credentialCalls).toEqual(["supabase"]);
    expect(calls).toHaveLength(2);
    expect(supabase).toMatchObject({ url: "https://example.supabase.co", apiKey: PUBLIC_KEY });
    expect(JSON.stringify(Object.keys(supabase))).not.toContain("key\"");
  });

  it("counts the fetches through the wrap of the run, with the host of the client", async () => {
    const { client } = fakeClient();
    credentialAnswer = () => client;
    const wrapped: Array<string | undefined> = [];
    const supabase = await openSupabase(stored, (fetchFn, host) => {
      wrapped.push(host);
      return fetchFn;
    });
    await supabase.fetch("https://example.supabase.co/x");
    expect(wrapped).toEqual(["example.supabase.co"]);
  });

  it("throws, and opens no credential, when the public key is not set", async () => {
    credentialCalls.length = 0;
    await expect(openSupabase({ supabaseUrl: "https://example.supabase.co" })).rejects.toThrow("./set-supabase-api-key");
    await expect(openSupabase({ supabaseUrl: "https://example.supabase.co" })).rejects.toThrow(SUPABASE_API_KEY_MISSING);
    expect(credentialCalls).toEqual([]);
  });

  it("does not leak a value when Kody gives something else than a client", async () => {
    credentialAnswer = () => FAKE_VALUE;
    const error = await openSupabaseFetch().catch((e: Error) => e);
    expect((error as Error).message).toBe("Kody credential supabase is not available.");
    expect(String(error)).not.toContain(FAKE_VALUE);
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

  it("accepts the optional public Supabase key and never returns it from ./configure", async () => {
    expect(parseDeploymentConfig({ ...config, supabaseApiKey: PUBLIC_KEY }).supabaseApiKey).toBe(PUBLIC_KEY);
    expect(parseDeploymentConfig(config)).not.toHaveProperty("supabaseApiKey");
    store.clear();
    await expect(saveDeploymentConfig(kodyStorage(), { ...config, supabaseApiKey: PUBLIC_KEY })).resolves.toEqual(saved);
    await expect(loadDeploymentConfig(kodyStorage())).resolves.toEqual({ ...config, supabaseApiKey: PUBLIC_KEY });
  });

  it("rejects a Supabase key that is not public, without repeating it", () => {
    const jwt = (role: string) => `${btoa('{"alg":"HS256"}')}.${btoa(JSON.stringify({ role })).replace(/=+$/, "")}.FAKE_SIGNATURE_0123456789`;
    expect(parseDeploymentConfig({ ...config, supabaseApiKey: jwt("anon") }).supabaseApiKey).toBe(jwt("anon"));
    for (const bad of ["sb_secret_FAKE0123456789abcdef", jwt("service_role"), jwt("automations_watcher"), "sb_publishable_short", "", 5, "a.b.c", "not a key"]) {
      const error = (() => {
        try {
          parseDeploymentConfig({ ...config, supabaseApiKey: bad });
        } catch (e) {
          return e as Error;
        }
      })();
      expect(error?.message).toContain("supabaseApiKey");
      if (typeof bad === "string" && bad !== "") expect(error?.message).not.toContain(bad);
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
    expect(() => parseDeploymentConfig({ ...config, extra: 1 })).toThrow("Permitted keys: supabaseUrl, familyId, credentialKey, supabaseApiKey, activenowCacheHours");
    expect(() => parseDeploymentConfig({ ...config, supabaseUrl: "http://x" })).toThrow("supabaseUrl");
    expect(() => parseDeploymentConfig({ ...config, supabaseUrl: "https://x/rest/v1" })).toThrow("supabaseUrl");
    expect(() => parseDeploymentConfig({ ...config, familyId: "a b" })).toThrow("familyId");
    expect(() => parseDeploymentConfig({ supabaseUrl: config.supabaseUrl })).toThrow("familyId");
    expect(() => parseDeploymentConfig({ ...config, credentialKey: "short" })).toThrow("credentialKey");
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
          if (/^\s*type\s/.test(name)) continue; // a type import has no runtime export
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

  it("are imported only by kody.ts and the two entry files that open telegram-bot", () => {
    const importers = files(join(root, "packages"))
      .filter((file) => !file.endsWith(".test.ts") && !file.endsWith("kody-runtime.d.ts"))
      .filter((file) => /from\s+["']kody:runtime["']/.test(readFileSync(file, "utf8")))
      .map((file) => file.slice(root.length + 1));
    // The two entry files that open the Kody URL credential `telegram-bot` call `credential` with a literal key. Kody reads literal keys in the source.
    expect(importers).toEqual(["packages/librus-watch/src/entry/common.ts", "packages/payments-watch/src/entry/common.ts", "packages/shared/src/kody.ts"]);
  });

  it("import only credential from kody:runtime in the two telegram upload entries", () => {
    for (const pkg of ["librus-watch", "payments-watch"]) {
      const source = readFileSync(join(root, "packages", pkg, "src/entry/common.ts"), "utf8");
      const clauses = [...source.matchAll(/import\s+([^;]*?)\s+from\s+["']kody:runtime["']/g)].map((match) => match[1]);
      expect(clauses, pkg).toEqual(["{ credential }"]);
    }
  });

  it("build no secret placeholder at runtime (Kody requires literal names)", () => {
    const computed = files(join(root, "packages"))
      .filter((file) => !file.endsWith(".test.ts"))
      .filter((file) => /\{\{secret:\$\{|["'`]\{\{secret:["'`]\s*\+/.test(readFileSync(file, "utf8")));
    expect(computed).toEqual([]);
  });
});
