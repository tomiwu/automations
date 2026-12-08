import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const sql = readFileSync(new URL("../../../supabase/migrations/0018_fee_payer_id.sql", import.meta.url), "utf8");

describe("0018_fee_payer_id.sql file", () => {
  it("only adds a nullable payer_id column and does not change rows", () => {
    expect(sql).toContain("add column if not exists payer_id text");
    expect(sql).not.toMatch(/not null/i);
    expect(sql).not.toMatch(/^\s*(update|delete|truncate|insert)\b/im);
  });
});
