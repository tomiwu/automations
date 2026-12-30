import { createMemoryStorage, ledgerCheckStream } from "@automations/librus-data";
import { fakeRuntime } from "@automations/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FAMILY_ID, NOW_ACCOUNT, SECRETS, activeNowOnlyConfig, fakeSessionSource } from "../test-fixtures.ts";

const NOW = new Date("2026-10-20T08:00:00Z");
const source = fakeSessionSource();
let ledgersFresh = true;

const entryDeps = vi.fn();
vi.mock("./common.ts", () => ({ entryDeps, telegramMessenger: { send: async () => undefined } }));

const { default: scheduled } = await import("./scheduled.ts");

async function depsOf() {
  const config = activeNowOnlyConfig();
  const storage = createMemoryStorage({ configs: [config], now: () => NOW });
  if (ledgersFresh) {
    await storage.appendEvents([
      {
        familyId: FAMILY_ID, childId: "c", stream: ledgerCheckStream(NOW_ACCOUNT), seq: 1, kind: "check", day: null,
        eventType: "LedgerChecked", payload: { readAt: NOW.toISOString(), outcome: "ok", entries: 0 }, contentHash: "h", source: "activities-watch",
      },
    ]);
  }
  const runtime = fakeRuntime({ now: NOW, secrets: SECRETS, respond: () => new Response("down", { status: 500 }) });
  return { runtime, storage, familyId: FAMILY_ID, createSource: () => source };
}

beforeEach(() => {
  source.error = undefined;
  ledgersFresh = true;
  entryDeps.mockImplementation(depsOf);
});

describe("scheduled entry", () => {
  it("rejects input before it reads the deps", async () => {
    entryDeps.mockClear();
    await expect(scheduled({ a: 1 })).rejects.toThrow("Unknown input key(s): a. Permitted keys: none.");
    await expect(scheduled(null as never)).rejects.toThrow("Input must be an object.");
    expect(entryDeps).not.toHaveBeenCalled();
  });

  it("returns ok true when every Account and ledger succeeded", async () => {
    expect(await scheduled()).toEqual({ ok: true });
  });

  it("returns ok false with the failed ledger and does not throw", async () => {
    ledgersFresh = false;
    expect(await scheduled()).toEqual({ ok: false, partialFailures: [{ part: "ledger", service: "activenow", outcome: "error" }] });
  });

  it("returns ok false with the failed Account when the Sessions read failed", async () => {
    source.error = new Error("ActiveNow: login rejected (check credentials)");
    expect(await scheduled()).toEqual({ ok: false, partialFailures: [{ part: "sessions", service: "activenow", outcome: "login_rejected" }] });
  });
});
