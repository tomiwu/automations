import { describe, expect, it } from "vitest";
import { configReport, dedupeParts, failureOutcome, formatPartialSummary, joinReports, scheduledResult, stepFault, type PartialFailure } from "./partial-failure.ts";

const part = (name: string, outcome = "error"): PartialFailure => ({ part: name, service: "librus", outcome });

describe("scheduledResult", () => {
  it("gives ok true and no list when nothing failed", () => {
    expect(scheduledResult([])).toEqual({ ok: true });
  });

  it("gives ok false with the list when a part failed", () => {
    expect(scheduledResult([part("timetable")])).toEqual({ ok: false, partialFailures: [part("timetable")] });
  });
});

describe("failureOutcome", () => {
  it.each([
    ["Librus: login rejected (check credentials)", "login_rejected"],
    ["EntitlementLimitError: plan limit reached", "fetch_cap"],
    ["Librus: login timed out after 20 s", "timeout"],
    ["HTTP 500 for the page", "error"],
  ])("gives a code for %s", (message, code) => {
    expect(failureOutcome(message)).toBe(code);
  });

  it("never returns the message text", () => {
    expect(failureOutcome("secret https://example.test/child-one")).toBe("error");
  });
});

describe("dedupeParts", () => {
  it("keeps the first entry of each part and service", () => {
    expect(dedupeParts([part("homework", "login_rejected"), part("homework"), part("timetable")])).toEqual([part("homework", "login_rejected"), part("timetable")]);
  });
});

describe("formatPartialSummary", () => {
  const ledger = (service: string): PartialFailure => ({ part: "ledger", service, outcome: "error" });

  it("counts ledgers against the total", () => {
    expect(formatPartialSummary([ledger("edusky"), ledger("mondo"), ledger("mondo")], 6)).toBe("partial failure: 3 of 6 ledgers not read");
  });

  it("counts the other parts apart from the ledgers", () => {
    expect(formatPartialSummary([part("grades"), ledger("edusky")], 2)).toBe("partial failure: 1 of 2 ledgers not read; parts not ok: 1");
    expect(formatPartialSummary([part("grades")])).toBe("partial failure: parts not ok: 1");
  });
});

describe("run reports", () => {
  it("gives the text and an error entry for a failed step, with no message in the entry", () => {
    expect(stepFault("deliver", "telegram", new Error("telegram down"))).toEqual({
      failures: ["deliver: telegram down"],
      partialFailures: [{ part: "deliver", service: "telegram", outcome: "error" }],
    });
    expect(stepFault("journal", "supabase", "db down").failures).toEqual(["journal: db down"]);
  });

  it("gives one config entry for each bad Account, with no Account ID", () => {
    expect(configReport(["account bad: unknown service"])).toEqual({
      failures: ["account bad: unknown service"],
      partialFailures: [{ part: "account", service: "config", outcome: "invalid" }],
    });
  });

  it("joins the reports in their order", () => {
    const one = { failures: ["a"], partialFailures: [part("grades")] };
    const two = { failures: ["b"], partialFailures: [part("timetable")] };
    expect(joinReports([one, { failures: [], partialFailures: [] }, two])).toEqual({ failures: ["a", "b"], partialFailures: [part("grades"), part("timetable")] });
  });
});
