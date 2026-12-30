import { countFetches, createFetchBudget, fakeRuntime, LEDGER_KEY, type LedgerStore } from "@automations/shared";
import { createMemoryStorage } from "@automations/librus-data";
import { describe, expect, it } from "vitest";
import type { Messenger } from "./deliver.ts";
import { loginRetryAllowed, runLibrusWatch, type RunDeps } from "./run.ts";
import { LibrusSession, LibrusTimeoutError } from "./session.ts";
import { createLibrusSource } from "./source.ts";
import { FAMILY_ID, testConfig } from "./test-fixtures.ts";

const ORIGIN = "https://school.example.org";
const account = { origin: ORIGIN, login_secret: "CHILD1_LIBRUS_LOGIN", password_secret: "CHILD1_LIBRUS_PASSWORD" };
const secrets = { CHILD1_LIBRUS_LOGIN: "login-value", CHILD1_LIBRUS_PASSWORD: "password-value" };
const PORTAL = '<iframe src="https://api.librus.pl/loguj/form"></iframe>';
const timeout = () => Object.assign(new Error("slow"), { name: "TimeoutError" });

/** A fake Librus. `portal` decides the answer of the n-th request to the portal (1 is the first). */
function librus(portal: (attempt: number) => Response, post: () => Response = () => new Response(JSON.stringify({ status: "ok", goTo: "/landing" }))) {
  let portalCalls = 0;
  let posts = 0;
  const runtime = fakeRuntime({
    secrets,
    now: new Date("2026-01-07T10:00:00Z"),
    respond: (input, init) => {
      const url = new URL(input);
      if (url.host === "portal.librus.pl") return portal((portalCalls += 1));
      if (url.host === "api.librus.pl" && init?.method === "POST") {
        posts += 1;
        return post();
      }
      if (url.host === "api.librus.pl") return new Response("form");
      return new Response("ok");
    },
  });
  return { runtime, portalCalls: () => portalCalls, posts: () => posts };
}

const failFirst = (count: number) => (attempt: number) => {
  if (attempt <= count) throw timeout();
  return new Response(PORTAL);
};

function session(fake: ReturnType<typeof librus>, extra: Partial<ConstructorParameters<typeof LibrusSession>[2]> = {}) {
  const delays: number[] = [];
  const made = new LibrusSession(fake.runtime, account, { sleep: async (ms) => void delays.push(ms), ...extra });
  return { made, delays };
}

describe("Librus login retry after a transient timeout", () => {
  it("logs in on the second attempt after one timeout, with one warn line and one backoff", async () => {
    const fake = librus(failFirst(1));
    const { made, delays } = session(fake);
    await made.login();
    expect(fake.portalCalls()).toBe(2);
    expect(fake.posts()).toBe(1);
    expect(delays).toHaveLength(1);
    const warns = fake.runtime.logs.filter((entry) => entry.level === "warn");
    expect(warns).toHaveLength(1);
    expect(warns[0]?.message).toMatch(/^retry librus login attempt=1\/2 error=LibrusTimeoutError wait=\d+ms$/);
    expect(JSON.stringify(fake.runtime.logs)).not.toContain("login-value");
  });

  it("fails after exactly 2 attempts when both time out", async () => {
    const fake = librus(failFirst(5));
    const { made } = session(fake);
    await expect(made.login()).rejects.toBeInstanceOf(LibrusTimeoutError);
    expect(fake.portalCalls()).toBe(2);
  });

  it("does not retry in a later login call after the session used its 2 attempts", async () => {
    const fake = librus(failFirst(5));
    const { made } = session(fake);
    await expect(made.login()).rejects.toBeInstanceOf(LibrusTimeoutError);
    await expect(made.login()).rejects.toBeInstanceOf(LibrusTimeoutError);
    expect(fake.portalCalls()).toBe(3);
  });

  it("does not retry when the login is rejected", async () => {
    const fake = librus(failFirst(0), () => new Response(JSON.stringify({ status: "error" })));
    const { made, delays } = session(fake);
    await expect(made.login()).rejects.toThrow("login rejected");
    expect(fake.portalCalls()).toBe(1);
    expect(delays).toEqual([]);
  });

  it("does not retry an HTTP 400 answer that is not a login form (a parse error)", async () => {
    const fake = librus(() => new Response("<html>changed</html>", { status: 400 }));
    const { made } = session(fake);
    await expect(made.login()).rejects.toThrow("login iframe not found");
    expect(fake.portalCalls()).toBe(1);
  });

  it("does not retry when the caller says the fetch budget is below the reserve", async () => {
    const fake = librus(failFirst(1));
    const { made, delays } = session(fake, { allowLoginRetry: async () => false });
    await expect(made.login()).rejects.toBeInstanceOf(LibrusTimeoutError);
    expect(fake.portalCalls()).toBe(1);
    expect(delays).toEqual([]);
  });

  it("counts the extra requests in the fetch counter", async () => {
    const fake = librus(failFirst(1));
    const counter = countFetches(fake.runtime.fetch);
    const runtime = { ...fake.runtime, fetch: counter.fetch };
    const made = new LibrusSession(runtime, account, { sleep: async () => undefined });
    await made.login();
    expect(counter.count().hosts["portal.librus.pl"]).toBe(2);
  });

  it("gives a source that works after the retry, and fails fast after two timeouts", async () => {
    const ok = librus(failFirst(1));
    const source = createLibrusSource(ok.runtime, account, { timezone: "UTC", sleep: async () => undefined });
    await expect(source.currentItems("grades")).resolves.toEqual([]);
    const down = librus(failFirst(9));
    const dead = createLibrusSource(down.runtime, account, { timezone: "UTC", sleep: async () => undefined });
    await expect(dead.currentItems("grades")).rejects.toBeInstanceOf(LibrusTimeoutError);
    const count = down.runtime.requests.length;
    await expect(dead.currentItems("grades")).rejects.toBeInstanceOf(LibrusTimeoutError);
    expect(down.runtime.requests.length).toBe(count);
    expect(down.portalCalls()).toBe(2);
  });
});

function ledger(used: number): LedgerStore {
  const data = new Map<string, unknown>([[LEDGER_KEY, JSON.stringify({ week: "2026-01-05", used })]]);
  return { get: async (key) => data.get(key), set: async (key, value) => void data.set(key, value) };
}

describe("loginRetryAllowed", () => {
  const now = () => new Date("2026-01-07T10:00:00Z");

  it("is not set without a budget", () => {
    expect(loginRetryAllowed({} as RunDeps)).toBeUndefined();
  });

  it("allows the retry above the reserve and refuses it below the reserve", async () => {
    const budget = (used: number) => createFetchBudget({ store: ledger(used), now });
    const deps = (used: number, fetchReserve?: number) => ({ budget: budget(used), fetchReserve }) as RunDeps;
    expect(await loginRetryAllowed(deps(100))!()).toBe(true);
    expect(await loginRetryAllowed(deps(2400))!()).toBe(false);
    expect(await loginRetryAllowed(deps(2300, 300))!()).toBe(false);
    expect(await loginRetryAllowed(deps(2300, 100))!()).toBe(true);
  });

  it("counts the fetches that the run made already", async () => {
    let total = 0;
    const counter = { count: () => ({ total, hosts: {} }) };
    const allowed = loginRetryAllowed({ budget: createFetchBudget({ store: ledger(2300), now }), counter } as unknown as RunDeps)!;
    expect(await allowed()).toBe(true);
    total = 60;
    expect(await allowed()).toBe(false);
  });

  it("counts the fetches of the run before the source was made (config reads, earlier Accounts)", async () => {
    const counter = { count: () => ({ total: 60, hosts: {} }) };
    const allowed = loginRetryAllowed({ budget: createFetchBudget({ store: ledger(2300), now }), counter } as unknown as RunDeps)!;
    expect(await allowed()).toBe(false);
  });
});

describe("runLibrusWatch with a login timeout", () => {
  function runDeps(used: number | undefined, failures: number) {
    const fake = librus(failFirst(failures));
    const config = testConfig();
    const storage = createMemoryStorage({ configs: [config] });
    const messenger: Messenger = { send: async () => undefined };
    const budget = used === undefined ? undefined : createFetchBudget({ store: ledger(used), now: () => fake.runtime.now() });
    const runtime = Object.assign(fake.runtime, { secret: async (name: string) => secrets[name as keyof typeof secrets] ?? "value" });
    const deps: RunDeps = { runtime, storage, messenger, familyId: FAMILY_ID, budget, sleep: async () => undefined };
    return { fake, deps };
  }

  it("makes the second login attempt above the reserve", async () => {
    const { fake, deps } = runDeps(100, 1);
    await runLibrusWatch(deps);
    expect(fake.portalCalls()).toBeGreaterThanOrEqual(2);
    expect(fake.posts()).toBe(1);
  });

  it("makes one login attempt below the reserve", async () => {
    const { fake, deps } = runDeps(2400, 1);
    await runLibrusWatch(deps);
    expect(fake.portalCalls()).toBe(1);
    expect(fake.posts()).toBe(0);
  });
});
