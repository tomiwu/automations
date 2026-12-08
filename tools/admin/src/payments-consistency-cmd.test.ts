import { describe, expect, it } from "vitest";
import { consistencyData } from "./payments-consistency-cmd.ts";

const head = { stream: "payment:c1:f1:2026-12", payload: { month: "2026-12", status: "pending", amount: 1, amountSource: "config" } };
const row = { id: "p1", stream: head.stream, status: "pending", amount: 1, amountSource: "config", notifiedAt: null, remindedAt: null };

describe("consistencyData", () => {
  it("builds a month report", () => {
    const data = consistencyData([head], [row], "2026-12", 1, 1);
    expect(data.monthReport).toMatchObject({ journalCount: 1, tableCount: 1 });
    expect(data.differences).toEqual([]);
  });
});