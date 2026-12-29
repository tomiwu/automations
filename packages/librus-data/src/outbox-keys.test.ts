import { describe, expect, it } from "vitest";
import { createMemoryStorage } from "./memory.ts";
import { PAYMENT_NOTICE_TYPES, classifyOutboxKey, paymentNoticeKey, pendingFor, splitOutbox } from "./outbox-keys.ts";
import type { Fee, NewNotification } from "./storage.ts";

const FAMILY = "00000000-0000-4000-8000-000000000001";
const FEE_ID = "00000000-0000-4000-8000-0000000000f1";
const ACCOUNT_ID = "00000000-0000-4000-8000-0000000000a1";

const note = (key: string): NewNotification => ({ key, familyId: FAMILY, chatId: "1000001", text: "Example" });

describe("paymentNoticeKey", () => {
  it("makes a key that the classifier gives back as the same type", () => {
    for (const type of PAYMENT_NOTICE_TYPES) {
      const parts = type.startsWith("payment") ? ["p1", "1000001"] : ["p1", "2026-12-10", "1000001"];
      expect(classifyOutboxKey(paymentNoticeKey(type, parts))).toEqual({ owner: "payments-watch", type });
    }
  });

  it("uses the distinct prefix payments-notice: for page failures and fetch caps", () => {
    expect(paymentNoticeKey("page-failure", [FEE_ID, "2026-12-10", "1000001"])).toBe(`payments-notice:failure:${FEE_ID}:2026-12-10:1000001`);
    expect(paymentNoticeKey("fetch-cap", ["2026-12-10", "1000001"])).toBe("payments-notice:fetch-cap:2026-12-10:1000001");
  });
});

describe("classifyOutboxKey", () => {
  it.each([
    ["payment:p1:1000001", "payment"],
    ["payment:p1:1000001:reminder", "payment-reminder"],
    ["failure:ledger:a1:2026-12-10:1000001", "ledger-failure"],
    ["fetch-cap:2026-12-10:1000001", "fetch-cap"],
    ["refund-check:p1:1000001", "refund-check"],
    ["cancel-notice:p1:3:1000001", "cancel-notice"],
    ["cancel-edit:p1:3:1000001", "cancel-edit"],
    ["debt-alert:p1:2026-12-10:1000001", "debt-alert"],
  ])("gives %s to payments-watch (%s)", (key, type) => {
    expect(classifyOutboxKey(key)).toEqual({ owner: "payments-watch", type });
  });

  it("leaves the keys of the other watchers alone", () => {
    for (const key of ["report:c1:2026-12-10:1000001", `activenow:${ACCOUNT_ID}:s1:1000001`, "librus:c1:m1:1000001"]) {
      expect(classifyOutboxKey(key)).toEqual({ owner: "other" });
    }
  });

  it("marks failure:<id> as a legacy failure that needs the Fee IDs", () => {
    expect(classifyOutboxKey(`failure:${FEE_ID}:2026-12-10:1000001`)).toEqual({ owner: "legacy-failure", id: FEE_ID });
  });
});

function storageWith(keys: string[], fees: Fee[] = []) {
  const storage = createMemoryStorage({ now: () => new Date("2026-12-10T08:00:00Z") });
  for (const fee of fees) storage.setFee(fee);
  const reads: string[] = [];
  const listFees = storage.listFees.bind(storage);
  storage.listFees = async (familyId) => (reads.push(familyId), listFees(familyId));
  return { storage, reads, seed: () => storage.enqueueNotifications(keys.map(note)) };
}

const fee = { id: FEE_ID, familyId: FAMILY } as Fee;

describe("splitOutbox", () => {
  it("does not read the Fees when no legacy failure entry exists", async () => {
    const { storage, reads, seed } = storageWith(["payment:p1:1000001", "report:c1:d:1000001"]);
    await seed();
    const split = await splitOutbox(storage, FAMILY, await storage.pendingNotifications(FAMILY));
    expect(split.payments.map((e) => e.key)).toEqual(["payment:p1:1000001"]);
    expect(split.others.map((e) => e.key)).toEqual(["report:c1:d:1000001"]);
    expect(reads).toEqual([]);
  });

  it("tells a legacy fee failure from a watcher failure by the Fee IDs", async () => {
    const { storage, reads, seed } = storageWith([`failure:${FEE_ID}:d:1000001`, `failure:${ACCOUNT_ID}:d:1000001`], [fee]);
    await seed();
    expect((await pendingFor(storage, FAMILY, "payments-watch")).map((e) => e.key)).toEqual([`failure:${FEE_ID}:d:1000001`]);
    expect((await pendingFor(storage, FAMILY, "other")).map((e) => e.key)).toEqual([`failure:${ACCOUNT_ID}:d:1000001`]);
    expect(reads).toHaveLength(2);
  });
});
