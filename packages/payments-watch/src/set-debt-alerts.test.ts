import type { KodyStorage } from "@automations/shared/kody";
import { describe, expect, it, vi } from "vitest";
import { setDebtAlerts } from "./set-debt-alerts.ts";

const KEY = Buffer.from("fake-key-for-tests-only-01234567").toString("base64");
const STORED = `{"supabaseUrl":"https://example.supabase.co","familyId":"family-1","credentialKey":"${KEY}","remindersEnabled":false,"paymentPhotos":false}`;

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

describe("setDebtAlerts", () => {
  it("sets only the flag, keeps the other stored fields and returns only the new value", async () => {
    const storage = fakeStorage(STORED);
    expect(await setDebtAlerts(storage, { debtAlertsEnabled: true })).toEqual({ debtAlertsEnabled: true });
    expect(storage.data.get("deployment-config")).toBe(`${STORED.slice(0, -1)},"debtAlertsEnabled":true}`);
  });

  it("turns the flag off", async () => {
    const storage = fakeStorage(`${STORED.slice(0, -1)},"debtAlertsEnabled":true}`);
    expect(await setDebtAlerts(storage, { debtAlertsEnabled: false })).toEqual({ debtAlertsEnabled: false });
    expect(storage.data.get("deployment-config")).toBe(`${STORED.slice(0, -1)},"debtAlertsEnabled":false}`);
  });

  it("changes the config that ./configure saves and the watcher loads", async () => {
    const { saveDeploymentConfig, loadDeploymentConfig } = await import("@automations/shared/kody");
    const storage = fakeStorage();
    await saveDeploymentConfig(storage, { supabaseUrl: "https://example.supabase.co", familyId: "family-1", credentialKey: KEY });
    expect((await loadDeploymentConfig(storage)).debtAlertsEnabled).toBeUndefined();
    await setDebtAlerts(storage, { debtAlertsEnabled: true });
    expect((await loadDeploymentConfig(storage)).debtAlertsEnabled).toBe(true);
  });

  it.each([
    ["another key", { debtAlertsEnabled: true, remindersEnabled: true }],
    ["the key of another flag", { remindersEnabled: true }],
    ["a missing flag", {}],
    ["a text value", { debtAlertsEnabled: "true" }],
    ["null input", null],
  ])("rejects %s and writes nothing", async (_name, input) => {
    const storage = fakeStorage(STORED);
    await expect(setDebtAlerts(storage, input)).rejects.toThrow();
    expect(storage.sets).toBe(0);
  });

  it("fails and writes nothing when the config is not set", async () => {
    const storage = fakeStorage();
    await expect(setDebtAlerts(storage, { debtAlertsEnabled: true })).rejects.toThrow(/not set/);
    expect(storage.sets).toBe(0);
  });
});
