import type { KodyStorage } from "@automations/shared/kody";
import { describe, expect, it, vi } from "vitest";
import { setDashboardReadJournal } from "./set-dashboard-read-journal.ts";

const KEY = Buffer.from("fake-key-for-tests-only-01234567").toString("base64");
const STORED = `{"supabaseUrl":"https://example.supabase.co","familyId":"family-1","credentialKey":"${KEY}","activenowCacheHours":12,"fetchReserve":100,"paymentPhotos":true,"dashboardReadJournal":false}`;

function fakeStorage(initial?: unknown): KodyStorage & { data: Map<string, unknown>; sets: number } {
  const data = new Map<string, unknown>();
  if (initial !== undefined) data.set("deployment-config", initial);
  const storage = {
    data,
    sets: 0,
    get: async (key: string) => data.get(key),
    set: async (key: string, value: string) => {
      storage.sets += 1;
      data.set(key, value);
    },
  };
  return storage;
}

vi.mock("kody:runtime", () => ({ packageContext: undefined, packageStorage: () => undefined }));

describe("setDashboardReadJournal", () => {
  it("uses the storage key of ./configure", async () => {
    const shared = await import("@automations/shared/kody");
    const storage = fakeStorage();
    await setDashboardReadJournal(storage, { dashboardReadJournal: true }).catch(() => undefined);
    await shared.saveDeploymentConfig(storage, { supabaseUrl: "https://example.supabase.co", familyId: "family-1", credentialKey: KEY });
    expect([...storage.data.keys()]).toEqual([shared.DEPLOYMENT_CONFIG_KEY]);
    expect(await setDashboardReadJournal(storage, { dashboardReadJournal: true })).toEqual({ dashboardReadJournal: true });
  });

  it("turns the flag on and returns only the new value", async () => {
    const storage = fakeStorage(STORED);
    const output = await setDashboardReadJournal(storage, { dashboardReadJournal: true });
    expect(output).toEqual({ dashboardReadJournal: true });
    console.log(JSON.stringify(output));
    const saved = storage.data.get("deployment-config") as string;
    expect(saved).toBe(STORED.replace('"dashboardReadJournal":false', '"dashboardReadJournal":true'));
  });

  it("turns the flag off", async () => {
    const storage = fakeStorage(STORED.replace('"dashboardReadJournal":false', '"dashboardReadJournal":true'));
    expect(await setDashboardReadJournal(storage, { dashboardReadJournal: false })).toEqual({ dashboardReadJournal: false });
    expect(storage.data.get("deployment-config")).toBe(STORED);
  });

  it("keeps the other fields byte-identical when the flag was not stored", async () => {
    const before = STORED.replace(',"dashboardReadJournal":false', "");
    const storage = fakeStorage(before);
    await setDashboardReadJournal(storage, { dashboardReadJournal: true });
    expect(storage.data.get("deployment-config")).toBe(`${before.slice(0, -1)},"dashboardReadJournal":true}`);
  });

  it("keeps a key that the normal validation would reject", async () => {
    const odd = STORED.replace(KEY, "not-a-valid-key");
    const storage = fakeStorage(odd);
    await setDashboardReadJournal(storage, { dashboardReadJournal: true });
    expect((storage.data.get("deployment-config") as string).includes('"credentialKey":"not-a-valid-key"')).toBe(true);
  });

  it("accepts a stored config that the storage returns as an object", async () => {
    const storage = fakeStorage(JSON.parse(STORED));
    await setDashboardReadJournal(storage, { dashboardReadJournal: true });
    expect(storage.data.get("deployment-config")).toBe(STORED.replace('"dashboardReadJournal":false', '"dashboardReadJournal":true'));
  });

  it("does not put the key in the output, the errors or the logs", async () => {
    const logs = [vi.spyOn(console, "log"), vi.spyOn(console, "error"), vi.spyOn(console, "warn"), vi.spyOn(console, "info")];
    const storage = fakeStorage(STORED);
    const texts: string[] = [JSON.stringify(await setDashboardReadJournal(storage, { dashboardReadJournal: true }))];
    for (const bad of [{}, { dashboardReadJournal: "yes" }, { dashboardReadJournal: true, credentialKey: KEY }, null]) {
      await setDashboardReadJournal(storage, bad).catch((error: Error) => texts.push(error.message));
    }
    await setDashboardReadJournal(fakeStorage("{" + KEY), { dashboardReadJournal: true }).catch((error: Error) => texts.push(error.message));
    await setDashboardReadJournal(fakeStorage(`[${KEY}]`), { dashboardReadJournal: true }).catch((error: Error) => texts.push(error.message));
    texts.push(...logs.flatMap((spy) => spy.mock.calls.map((call) => call.join(" "))).filter((text) => !text.startsWith('{"dashboardReadJournal"')));
    expect(texts.length).toBeGreaterThan(5);
    for (const text of texts) expect(text).not.toContain(KEY);
    vi.restoreAllMocks();
  });

  it.each([
    ["an unknown key", { dashboardReadJournal: true, paymentPhotos: false }],
    ["a missing flag", {}],
    ["a text value", { dashboardReadJournal: "true" }],
    ["a number value", { dashboardReadJournal: 1 }],
    ["a null value", { dashboardReadJournal: null }],
    ["null input", null],
    ["a text input", "true"],
    ["an array input", [true]],
    ["no input", undefined],
  ])("rejects %s and leaves the storage as it is", async (_name, input) => {
    const storage = fakeStorage(STORED);
    await expect(setDashboardReadJournal(storage, input)).rejects.toThrow();
    expect(storage.sets).toBe(0);
    expect(storage.data.get("deployment-config")).toBe(STORED);
  });

  it.each([undefined, null, ""])("fails and writes nothing when the config is %j", async (initial) => {
    const storage = fakeStorage(initial);
    await expect(setDashboardReadJournal(storage, { dashboardReadJournal: true })).rejects.toThrow(/not set/);
    expect(storage.sets).toBe(0);
  });

  it("fails and writes nothing when the stored config is not an object", async () => {
    for (const bad of ["not json", "[1]", "null", "42"]) {
      const storage = fakeStorage(bad);
      await expect(setDashboardReadJournal(storage, { dashboardReadJournal: true })).rejects.toThrow(/stored deployment config/);
      expect(storage.sets).toBe(0);
    }
  });
});
