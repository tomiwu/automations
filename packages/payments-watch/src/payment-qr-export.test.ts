import { readFileSync, writeFileSync } from "node:fs";
import { createSupabaseStorage, derivedFeeId, type Fee, type NewJournalEvent } from "@automations/librus-data";
import { createFakePostgrest } from "@automations/librus-data/fake-postgrest";
import { countFetches, fakeRuntime } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { paymentQrExport } from "./payment-qr-export.ts";
import {
  ACCOUNT_ACTIVENOW, ACCOUNT_EDUSKY, account, CHILD1, config, entry, FAMILY_ID, hoursBefore, NOW, NRB, realFee, seedLedger, snapshot,
} from "./test-fixtures/ledger.ts";

const SUPABASE = "https://project.example.test";
const KEY = "test-key";
const CHILD2 = "00000000-0000-4000-8000-0000000000c2";
const FEE_MANUAL = "00000000-0000-4000-8000-0000000000f1";
const FEE_EDUSKY = "00000000-0000-4000-8000-0000000000f2";
const FEE_NO_ACCOUNT = "00000000-0000-4000-8000-0000000000f3";
const FEE_BAD_NRB = "00000000-0000-4000-8000-0000000000f4";
const FEE_DANCE = derivedFeeId(ACCOUNT_ACTIVENOW, "Dance");
const FIXTURE = new URL("./test-fixtures/payment-qr-export.json", import.meta.url);

let counter = 0;
const payment = (childId: string, feeId: string, month: string, day: string | null, extra: Record<string, unknown> = {}): NewJournalEvent => ({
  familyId: FAMILY_ID, childId, seq: 1, kind: "payment", eventType: "PaymentDue", contentHash: `h${counter++}`, source: "payments-watch",
  stream: `payment:${childId}:${feeId}:${month}`, day,
  payload: { status: "pending", amount: 12000, amountSource: "config", organizer: "Example Organizer", month, feeId, childId, familyId: FAMILY_ID, ...extra },
});

const check = (childId: string): NewJournalEvent => ({
  familyId: FAMILY_ID, childId, seq: 1, kind: "check", eventType: "CheckCompleted", contentHash: `c${counter++}`, source: "payments-watch",
  stream: `check:payments-watch:${childId}`, day: "2026-12-10", payload: { checkedAt: NOW.toISOString() },
});

const fees = (): Fee[] => [
  realFee({ id: FEE_MANUAL, nip: "1234563218", payerId: "AGR1", title: "Example fee" }),
  realFee({ id: FEE_EDUSKY, accountId: ACCOUNT_EDUSKY, organizer: "Example School", recipientName: "Example School" }),
  realFee({ id: FEE_NO_ACCOUNT, account: "" }),
  realFee({ id: FEE_BAD_NRB, account: "61109010140000071219812875" }),
];

const scenario = (): NewJournalEvent[] => [
  payment(CHILD1, FEE_MANUAL, "2026-12", "2026-12-20"),
  payment(CHILD1, FEE_EDUSKY, "2026-12", "2026-12-15", { amount: 5000, organizer: "Example School" }),
  payment(CHILD1, FEE_DANCE, "2026-12", "2026-12-15", { amount: 8000, organizer: "Example Dance" }),
  payment(CHILD1, FEE_NO_ACCOUNT, "2026-12", null),
  payment(CHILD1, FEE_BAD_NRB, "2026-11", "2026-11-05"),
  payment(CHILD1, FEE_MANUAL, "2026-11", "2026-11-06", { amount: null }),
  payment(CHILD1, FEE_EDUSKY, "2026-11", "2026-11-07", { amount: 4000, organizer: "Example School" }),
  payment(CHILD2, FEE_MANUAL, "2026-12", "2026-12-21"),
  payment(CHILD1, FEE_MANUAL, "2026-10", "2026-10-20", { status: "paid" }),
  payment(CHILD1, FEE_MANUAL, "2025-12", "2025-12-20"),
  payment(CHILD1, FEE_MANUAL, "2025-11", "2025-11-20"),
  payment(CHILD1, FEE_MANUAL, "2027-01", "2027-01-20"),
  check(CHILD1),
];

interface Setup {
  events?: NewJournalEvent[];
  eduskyReadAt?: string;
  eduskyEntries?: ReturnType<typeof entry>[];
}

async function setup({ events = scenario(), eduskyReadAt = hoursBefore(1), eduskyEntries }: Setup = {}) {
  const server = createFakePostgrest(NOW, KEY);
  const accounts = [account(ACCOUNT_ACTIVENOW, "activenow"), account(ACCOUNT_EDUSKY, "edusky")];
  const base = config(accounts);
  base.children.push({ ...base.children[0]!, id: CHILD2, name: "Child Two" });
  server.seedConfig(base);
  for (const fee of fees()) server.seedFee(fee);
  const supabase = { url: SUPABASE, key: KEY, fetch: server.fetch, now: () => NOW };
  const writer = createSupabaseStorage(supabase);
  await writer.appendEvents(events);
  const transfer = { account: NRB, recipientName: "Example School", nip: "1234563218" };
  await seedLedger(writer, {
    accountId: ACCOUNT_EDUSKY, readAt: eduskyReadAt,
    snapshot: snapshot(ACCOUNT_EDUSKY, { service: "edusky", transfer, entries: eduskyEntries ?? [entry("2026-12-15", "Piano", 5000)] }),
  });
  await seedLedger(writer, {
    accountId: ACCOUNT_ACTIVENOW,
    snapshot: snapshot(ACCOUNT_ACTIVENOW, { transfer: { account: "", recipientName: "", payuOnly: true }, entries: [entry("2026-12-15", "Dance", 8000)] }),
  });
  const counting = countFetches(server.fetch);
  const storage = createSupabaseStorage({ ...supabase, fetch: counting.fetch });
  return { runtime: fakeRuntime({ now: NOW }), storage, familyId: FAMILY_ID, counter: counting };
}

const reasons = (out: Awaited<ReturnType<typeof paymentQrExport>>) =>
  out.payments.map((p) => `${p.month}/${p.dueDate}/${p.qrUnavailableReason ?? "qr"}`);

describe("paymentQrExport", () => {
  it("matches the fixture", async () => {
    const { fetches, ...out } = await paymentQrExport(await setup());
    expect(fetches).toBeDefined();
    if (process.env.WRITE_FIXTURE === "1") writeFileSync(FIXTURE, `${JSON.stringify(out, null, 2)}\n`);
    expect(out).toEqual(JSON.parse(readFileSync(FIXTURE, "utf8")));
  });

  it("sets partial true when a ledger of a requested Child is not fresh, and false when all are fresh", async () => {
    expect((await paymentQrExport(await setup())).partial).toBe(false);
    expect((await paymentQrExport(await setup({ eduskyReadAt: hoursBefore(30) }))).partial).toBe(true);
  });

  it("returns pending Payments of 13 months, ordered by due date with null last, then paymentId", async () => {
    const out = await paymentQrExport(await setup());
    expect(out.payments.map((p) => p.dueDate)).toEqual([
      "2025-12-20", "2026-11-05", "2026-11-06", "2026-11-07", "2026-12-15", "2026-12-15", "2026-12-20", "2026-12-21", null,
    ]);
    const same = out.payments.filter((p) => p.dueDate === "2026-12-15").map((p) => p.paymentId);
    expect(same).toEqual([...same].sort());
    expect(out.payments.every((p) => p.status === "pending" && p.currency === "PLN")).toBe(true);
  });

  it("gives a reason for each Payment that has no QR", async () => {
    const out = await paymentQrExport(await setup());
    expect(reasons(out)).toEqual([
      "2025-12/2025-12-20/qr", "2026-11/2026-11-05/invalid_transfer_data", "2026-11/2026-11-06/unknown_amount",
      "2026-11/2026-11-07/stale_ledger", "2026-12/2026-12-15/qr", "2026-12/2026-12-15/online_only",
      "2026-12/2026-12-20/qr", "2026-12/2026-12-21/qr", "2026-12/null/missing_transfer_data",
    ]);
  });

  it("filters by childIds and lists lastSavedAt of each requested Child", async () => {
    const deps = await setup();
    const one = await paymentQrExport(deps, { childIds: [CHILD2] });
    expect(one.payments.map((p) => p.childId)).toEqual([CHILD2]);
    expect(one.lastSavedAt).toEqual({ [CHILD2]: null });
    const all = await paymentQrExport(deps);
    expect(all.lastSavedAt).toEqual({ [CHILD1]: NOW.toISOString(), [CHILD2]: null });
  });

  it("drops a Payment that a parent decided", async () => {
    const decided = scenario();
    const first = decided[0]!;
    decided.push({ ...first, seq: 2, eventType: "PaymentPaid", contentHash: "paid", payload: { ...first.payload, status: "paid" } });
    const out = await paymentQrExport(await setup({ events: decided }));
    expect(out.payments.filter((p) => p.dueDate === "2026-12-20")).toEqual([]);
    expect(out.payments.filter((p) => p.childId === CHILD2)).toHaveLength(1);
  });

  it("limits qrValidUntil to 6 hours, or to the end of the ledger freshness", async () => {
    const wide = await paymentQrExport(await setup());
    const manual = wide.payments.find((p) => p.dueDate === "2026-12-20")!;
    const edusky = wide.payments.find((p) => p.dueDate === "2026-12-15" && p.qrPayload !== null)!;
    const sixHours = new Date(NOW.getTime() + 6 * 3_600_000).toISOString();
    expect([manual.qrValidUntil, edusky.qrValidUntil]).toEqual([sixHours, sixHours]);
    const narrow = await paymentQrExport(await setup({ eduskyReadAt: hoursBefore(22) }));
    const ledger = narrow.payments.find((p) => p.dueDate === "2026-12-15" && p.qrPayload !== null)!;
    expect(ledger.qrValidUntil).toBe(new Date(NOW.getTime() + 4 * 3_600_000).toISOString());
  });

  it("gives no QR for a stale or changed ledger", async () => {
    const stale = await paymentQrExport(await setup({ eduskyReadAt: hoursBefore(30) }));
    expect(stale.payments.find((p) => p.dueDate === "2026-12-15" && p.method === "bank_transfer")?.qrUnavailableReason).toBe("stale_ledger");
    const changed = await paymentQrExport(await setup({ eduskyEntries: [entry("2026-12-15", "Piano", 6000)] }));
    expect(changed.payments.filter((p) => p.dueDate === "2026-12-15").map((p) => p.qrUnavailableReason).sort()).toEqual(["online_only", "stale_ledger"]);
    const settled = await paymentQrExport(await setup({ eduskyEntries: [entry("2026-12-15", "Piano", 5000), entry("2026-12-16", "Piano", 5000, "payment")] }));
    expect(settled.payments.find((p) => p.dueDate === "2026-12-15" && p.method === "bank_transfer")?.qrPayload).toBeNull();
  });

  it("builds the text with the ZBP rules and never returns it for other fields", async () => {
    const out = await paymentQrExport(await setup());
    const manual = out.payments.find((p) => p.dueDate === "2026-12-20" && p.childId === CHILD1)!;
    expect(manual.qrPayload).toBe(`1234563218|PL|${NRB}|012000|Example Recipient|AGR1 Child 12/2026|||`);
    expect(manual.method).toBe("bank_transfer");
  });

  it("rejects bad input", async () => {
    const deps = await setup();
    await expect(paymentQrExport(deps, { x: 1 })).rejects.toThrow("Unknown input");
    await expect(paymentQrExport(deps, { childIds: ["nope"] })).rejects.toThrow("Unknown child");
    await expect(paymentQrExport(deps, { childIds: "nope" })).rejects.toThrow("childIds");
    await expect(paymentQrExport(deps, { childIds: [] })).rejects.toThrow("childIds");
    await expect(paymentQrExport(deps, { childIds: [1] })).rejects.toThrow("childIds");
  });

  it("writes nothing and logs no QR text", async () => {
    const deps = await setup();
    const logs: string[] = [];
    const runtime = { ...deps.runtime, log: (_level: string, message: string) => void logs.push(message) } as typeof deps.runtime;
    const out = await paymentQrExport({ ...deps, runtime });
    const methods = deps.counter.count();
    expect(methods.hosts).toEqual({ "project.example.test": methods.total });
    for (const line of logs) for (const p of out.payments) expect(line).not.toContain(p.qrPayload ?? "\u0000");
    expect(logs.join(" ")).not.toContain(NRB);
  });
});

describe("paymentQrExport fetch count", () => {
  it("uses the same fetch count with transfer profiles from the package storage", async () => {
    const profile = { accountId: ACCOUNT_ACTIVENOW, recipientName: "Example Recipient", nrb: NRB, titleTemplate: "{childName} {MM/YYYY}", recipientConfirmed: true, titleConfirmed: true };
    const without = await paymentQrExport(await setup());
    const profileStorage = { get: async () => JSON.stringify([profile]) };
    const withProfile = await paymentQrExport({ ...(await setup()), profileStorage });
    expect(withProfile.fetches!.total).toBe(without.fetches!.total);
    expect(withProfile.payments.find((p) => p.amount === 8000)?.qrPayload).toContain(`|PL|${NRB}|008000|Example Recipient|Child One 12/2026|`);
  });

  const events = (count: number) => Array.from({ length: count }, (_, index) => {
    const event = payment(index % 2 === 0 ? CHILD1 : CHILD2, FEE_MANUAL, "2026-12", `2026-12-${String(1 + (index % 28)).padStart(2, "0")}`);
    return { ...event, stream: `${event.stream}:${index}` };
  });

  it("uses at most 6 fetches, the same count for 1 and for 20 Payments", async () => {
    const one = await paymentQrExport(await setup({ events: [...events(1), check(CHILD1)] }));
    const many = await paymentQrExport(await setup({ events: [...events(20), check(CHILD1)] }));
    expect([one.payments.length, many.payments.length]).toEqual([1, 20]);
    expect(one.fetches!.total).toBeLessThanOrEqual(6);
    expect(many.fetches!.total).toBe(one.fetches!.total);
    expect(Object.keys(many.fetches!.hosts)).toEqual(["project.example.test"]);
  });
});
