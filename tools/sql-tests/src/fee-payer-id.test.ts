import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { psql } from "./psql.js";

const read = (name: string) => readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), "utf8");
const sql = read("0018_fee_payer_id.sql");
const url = process.env.TEST_DATABASE_URL;
const family = "00000000-0000-0000-0000-000000000018";
const child = "00000000-0000-0000-0000-0000000000c8";

describe("0018_fee_payer_id.sql file", () => {
  it("only adds a nullable payer_id column and does not change rows", () => {
    expect(sql).toContain("add column if not exists payer_id text");
    expect(sql).not.toMatch(/not null/i);
    expect(sql).not.toMatch(/^\s*(update|delete|truncate|insert)\b/im);
  });
});

describe.skipIf(!url)("0018_fee_payer_id.sql", () => {
  const db = url ?? "";
  const insertFee = (payerId: string) =>
    `insert into fees (family_id, child_id, organizer, recipient_name, account, title, due_day, payer_id) values ('${family}', '${child}', 'Example Club', 'Example Club', '61109010140000071219812874', 'Example fee', 15, ${payerId})`;

  beforeAll(() => {
    for (const name of ["0001_init.sql", "0005_payments.sql"]) expect(psql(db, read(name)).ok).toBe(true);
    expect(psql(db, sql).ok).toBe(true);
    expect(psql(db, sql).ok).toBe(true);
    const setup = [
      `insert into families (id, name) values ('${family}', 'Example Family') on conflict do nothing`,
      `insert into children (id, family_id, name) values ('${child}', '${family}', 'Child One') on conflict do nothing`,
    ];
    for (const statement of setup) expect(psql(db, statement).ok).toBe(true);
  });

  it("accepts no payer ID and an ID of 1 to 32 characters", () => {
    expect(psql(db, insertFee("null")).ok).toBe(true);
    expect(psql(db, insertFee("'AB12CD34/2026'")).ok).toBe(true);
    expect(psql(db, insertFee(`'${"A".repeat(32)}'`)).ok).toBe(true);
  });

  it("rejects an empty payer ID and an ID longer than 32 characters", () => {
    expect(psql(db, insertFee("''")).ok).toBe(false);
    expect(psql(db, insertFee(`'${"A".repeat(33)}'`)).ok).toBe(false);
  });
});
