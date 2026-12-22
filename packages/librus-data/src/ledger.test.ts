import { describe, expect, it } from "vitest";
import { ledgerCheckStream, ledgerEntryKeys, ledgerStream, shortHash } from "./ledger.ts";

describe("ledger streams", () => {
  it("names the snapshot stream and the check stream of an Account", () => {
    expect(ledgerStream("acc1")).toBe("ledger:acc1");
    expect(ledgerCheckStream("acc1")).toBe("check:activities-watch:ledger:acc1");
  });
});

describe("shortHash", () => {
  it("is stable, 12 hex characters, and differs for another text", () => {
    expect(shortHash("Monthly fee")).toBe(shortHash("Monthly fee"));
    expect(shortHash("Monthly fee")).toMatch(/^[0-9a-f]{12}$/);
    expect(shortHash("Monthly fee")).not.toBe(shortHash("Monthly fee "));
  });
});

describe("ledgerEntryKeys", () => {
  const row = { date: "2026-03-01", title: "Monthly fee", amount: 12000, kind: "charge" as const };

  it("gives the same keys for the same rows in two calls", () => {
    expect(ledgerEntryKeys([row, { ...row, kind: "payment" }])).toEqual(ledgerEntryKeys([row, { ...row, kind: "payment" }]));
  });

  it("holds date, kind and amount in the key", () => {
    const [entry] = ledgerEntryKeys([row]);
    expect(entry?.key.startsWith("2026-03-01:charge:12000:")).toBe(true);
    expect(entry).toMatchObject(row);
  });

  it("gives identical rows distinct keys with an occurrence index", () => {
    const keys = ledgerEntryKeys([row, row, row]).map((entry) => entry.key);
    expect(new Set(keys).size).toBe(3);
    expect(keys[1]?.endsWith("#2")).toBe(true);
    expect(keys[2]?.endsWith("#3")).toBe(true);
    expect(keys[0]?.includes("#")).toBe(false);
  });

  it("keeps the key of a row when another row is added after it", () => {
    const other = { ...row, date: "2026-04-01" };
    expect(ledgerEntryKeys([row, other])[0]?.key).toBe(ledgerEntryKeys([row])[0]?.key);
  });
});
