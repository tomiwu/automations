import type { Account } from "@automations/shared";
import { describe, expect, it } from "vitest";
import type { LedgerState } from "./ledger-view.ts";
import { partialFailuresOf } from "./scheduled-partial.ts";

const account = (service: string): Account => ({ id: "00000000-0000-4000-8000-0000000000a1", service }) as Account;
const state = (service: string, fresh: boolean, reason?: LedgerState["reason"]): LedgerState => ({ account: account(service), fresh, ...(reason ? { reason } : {}) });

describe("partialFailuresOf", () => {
  it("gives nothing when every ledger is fresh and no step failed", () => {
    expect(partialFailuresOf([state("edusky", true), state("mondo", true)], [])).toEqual([]);
  });

  it("gives one entry for each ledger that is not fresh, with the service and the reason code only", () => {
    const list = partialFailuresOf([state("edusky", false, "stale"), state("mondo", true), state("activenow", false, "login_redirect"), state("mondo", false)], []);
    expect(list).toEqual([
      { part: "ledger", service: "edusky", outcome: "stale" },
      { part: "ledger", service: "activenow", outcome: "login_redirect" },
      { part: "ledger", service: "mondo", outcome: "error" },
    ]);
    expect(JSON.stringify(list)).not.toContain("00000000");
  });

  it("gives one entry for each failed step, named by the step and its service", () => {
    expect(partialFailuresOf([], ["payments: db down", "photos: Telegram: login rejected", "deliver: telegram down", "mystery step: x"])).toEqual([
      { part: "payments", service: "supabase", outcome: "error" },
      { part: "photos", service: "telegram", outcome: "login_rejected" },
      { part: "deliver", service: "telegram", outcome: "error" },
      { part: "mystery step", service: "supabase", outcome: "error" },
    ]);
  });
});
