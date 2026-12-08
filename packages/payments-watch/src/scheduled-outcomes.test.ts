import { describe, expect, it } from "vitest";
import { consecutiveScheduledFailures, pushScheduledOutcome, readScheduledOutcomes, type ScheduledOutcome } from "./scheduled-outcomes.ts";

function store(initial?: string) {
  let value = initial;
  return {
    async get() { return value; },
    async set(_key: string, next: string) { value = next; },
  };
}

describe("scheduled outcomes", () => {
  it("reads an empty list when nothing was stored", async () => {
    expect(await readScheduledOutcomes(store())).toEqual([]);
  });

  it("reads an empty list when the stored JSON is invalid", async () => {
    expect(await readScheduledOutcomes(store("{not json"))).toEqual([]);
  });

  it("appends outcomes and keeps at most ten", async () => {
    const bag = store();
    const at = new Date("2026-12-08T08:00:00Z");
    for (let i = 0; i < 11; i++) await pushScheduledOutcome(bag, i % 2 === 0, at);
    const list = await readScheduledOutcomes(bag);
    expect(list).toHaveLength(10);
    expect(list[0]).toEqual({ at: at.toISOString(), ok: false });
    expect(list[9]).toEqual({ at: at.toISOString(), ok: true });
  });

  it("counts consecutive failures from the end", () => {
    const rows: ScheduledOutcome[] = [
      { at: "2026-12-06T08:00:00Z", ok: false },
      { at: "2026-12-07T08:00:00Z", ok: true },
      { at: "2026-12-08T08:00:00Z", ok: false },
    ];
    expect(consecutiveScheduledFailures(rows)).toBe(1);
    expect(consecutiveScheduledFailures([...rows, { at: "2026-12-09T08:00:00Z", ok: false }])).toBe(2);
    expect(consecutiveScheduledFailures([])).toBe(0);
  });
});