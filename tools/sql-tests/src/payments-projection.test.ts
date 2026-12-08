import { readFileSync } from "node:fs";
import { beforeAll, describe, expect, it } from "vitest";
import { asWatcher, psql } from "./psql.js";

const read = (name: string) => readFileSync(new URL(`../../../supabase/migrations/${name}`, import.meta.url), "utf8");
const sql = read("0019_payments_projection.sql");
const url = process.env.TEST_DATABASE_URL;
const family = "00000000-0000-0000-0000-000000000019";
const child = "00000000-0000-0000-0000-0000000000c9";
const fee = "00000000-0000-0000-0000-0000000000f9";
const nrb = "12345678901234567890123456";

describe("0019_payments_projection.sql file", () => {
  it("revokes watcher insert and update on payments", () => {
    expect(sql).toContain("revoke insert, update on payments from automations_watcher");
    expect(sql).toContain("drop policy if exists watcher_insert on payments");
    expect(sql).toContain("drop policy if exists watcher_update on payments");
    expect(sql).not.toMatch(/revoke delete/i);
  });
});

describe.skipIf(!url)("0019_payments_projection.sql", () => {
  const db = url ?? "";
  const insertPayment = (month: string) =>
    `insert into payments (family_id, fee_id, month, amount, amount_source, status) values ('${family}', '${fee}', '${month}', 10000, 'config', 'pending')`;

  beforeAll(() => {
    for (const name of ["0001_init.sql", "0005_payments.sql", "0019_payments_projection.sql"]) {
      expect(psql(db, read(name)).ok).toBe(true);
    }
    const seed = [
      `delete from families where id = '${family}'`,
      `insert into families (id, name) values ('${family}', 'Example Family')`,
      `insert into children (id, family_id, name) values ('${child}', '${family}', 'Child One')`,
      `insert into fees (id, family_id, child_id, organizer, recipient_name, nip, account, title, due_day, notify_day) values ('${fee}', '${family}', '${child}', 'Example Club', 'Example Club', '1234567890', '${nrb}', 'Fee', 15, 10)`,
    ].join("; ");
    expect(psql(db, seed).ok).toBe(true);
    expect(psql(db, insertPayment("2026-12")).ok).toBe(true);
  });

  it("lets the watcher read payments but not insert, update or delete them", () => {
    expect(asWatcher(db, `select status from payments where fee_id = '${fee}' and month = '2026-12'`).output).toContain("pending");
    expect(asWatcher(db, insertPayment("2027-01")).ok).toBe(false);
    expect(asWatcher(db, `update payments set status = 'paid' where fee_id = '${fee}' and month = '2026-12'`).ok).toBe(false);
    expect(asWatcher(db, `delete from payments where fee_id = '${fee}'`).ok).toBe(false);
  });
});