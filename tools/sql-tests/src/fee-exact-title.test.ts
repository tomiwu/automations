import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { psql } from "./psql.js";

const read = (name: string) => readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), "utf8");
const sql = read("0021_fee_exact_title.sql");
const url = process.env.TEST_DATABASE_URL;
const family = "00000000-0000-0000-0000-000000000021";
const child = "00000000-0000-0000-0000-0000000000d1";

describe("0021_fee_exact_title.sql file", () => {
  it("only adds a boolean column with default false and does not change rows", () => {
    expect(sql).toContain("add column if not exists exact_title boolean not null default false");
    expect(sql).not.toMatch(/^\s*(update|delete|truncate|insert)\b/im);
  });
});

describe.skipIf(!url)("0021_fee_exact_title.sql", () => {
  const db = url ?? "";
  const columns = "family_id, child_id, organizer, recipient_name, account, title, due_day";
  const values = `'${family}', '${child}', 'Example Club', 'Example Club', '61109010140000071219812874', 'Example fee', 15`;
  const exactOf = (title: string) => psql(db, `select exact_title from fees where title = '${title}'`);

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

  it("is false when the column is not set", () => {
    expect(psql(db, `insert into fees (${columns}) values (${values.replace("'Example fee'", "'Default fee'")})`).ok).toBe(true);
    expect(exactOf("Default fee").output).toBe("f");
  });

  it("accepts true and false", () => {
    const insert = (title: string, flag: string) =>
      psql(db, `insert into fees (${columns}, exact_title) values (${values.replace("'Example fee'", `'${title}'`)}, ${flag})`).ok;
    expect(insert("Exact fee", "true")).toBe(true);
    expect(insert("Loose fee", "false")).toBe(true);
    expect(exactOf("Exact fee").output).toBe("t");
    expect(exactOf("Loose fee").output).toBe("f");
  });

  it("rejects null", () => {
    expect(psql(db, `insert into fees (${columns}, exact_title) values (${values}, null)`).ok).toBe(false);
  });
});
