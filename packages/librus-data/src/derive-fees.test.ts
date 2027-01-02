import type { Account } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { assignCharge, coverCharges, coverageDate, deriveFees, derivedBalanceFeeId, derivedFeeId, isDerivedFeeId } from "./derive-fees.ts";
import { exampleFee, FAMILY_ID } from "./fixtures.ts";
import type { LedgerEntry, LedgerSnapshot } from "./ledger.ts";

const CHILD = "00000000-0000-4000-8000-0000000000c1";
const TODAY = "2026-12-10";
const NRB = "61109010140000071219812874";

const account = (id: string, service: Account["service"] = "activenow"): Account => ({
  id,
  family_id: FAMILY_ID,
  child_id: CHILD,
  service,
  origin: "https://organizer.example.org",
  group: null,
  login_secret: "CHILD1_ACTIVENOW_LOGIN",
  password_secret: "CHILD1_ACTIVENOW_PASSWORD",
  enabled: true,
});

const entry = (date: string, title: string, amount: number, kind: LedgerEntry["kind"] = "charge"): LedgerEntry => ({
  key: `${date}:${kind}:${amount}:${title}`,
  date,
  title,
  amount,
  kind,
});

const snapshot = (overrides: Partial<LedgerSnapshot> = {}): LedgerSnapshot => ({
  service: "activenow",
  accountId: "acc-1",
  banner: null,
  entries: [],
  ...overrides,
});

const derive = (snap: LedgerSnapshot, realFees = [exampleFee({ enabled: false })], accounts = [account("acc-1", snap.service as Account["service"])]) =>
  deriveFees([snap], accounts, realFees, TODAY);

describe("deriveFees entry-based", () => {
  it("derives one Fee for one open charge", () => {
    const [fee] = derive(snapshot({ entries: [entry("2026-12-15", "Dance December", 12000)] }));
    expect(fee).toMatchObject({
      id: derivedFeeId("acc-1", "Dance December"),
      childId: CHILD,
      organizer: "ActiveNow",
      title: "Dance December",
      amounts: { "2026-12": 12000 },
      dueDay: 15,
      notifyDay: 8,
      reminderDay: 15,
      accountId: "acc-1",
      enabled: true,
      settledMonths: [],
    });
    expect(fee!.id).toMatch(/^ledger-[0-9a-f]{12}$/);
    expect(isDerivedFeeId(fee!.id)).toBe(true);
  });

  it("sums two charges of the same title and month, with the earliest date as due day", () => {
    const fees = derive(snapshot({ entries: [entry("2026-12-20", "Dance", 5000), entry("2026-12-05", "Dance", 7000)] }));
    expect(fees).toHaveLength(1);
    expect(fees[0]).toMatchObject({ amounts: { "2026-12": 12000 }, dueDay: 5, notifyDay: 1, reminderDay: 5 });
  });

  it("derives one Fee for each title", () => {
    const fees = derive(snapshot({ entries: [entry("2026-12-05", "Dance", 5000), entry("2026-12-06", "Chess", 7000)] }));
    expect(fees.map((fee) => fee.title).sort()).toEqual(["Chess", "Dance"]);
    expect(new Set(fees.map((fee) => fee.id)).size).toBe(2);
  });

  it("keeps a separate amount for an upcoming month", () => {
    const [fee] = derive(snapshot({ entries: [entry("2026-12-05", "Dance", 5000), entry("2027-01-05", "Dance", 6000)] }));
    expect(fee!.amounts).toEqual({ "2026-12": 5000, "2027-01": 6000 });
  });

  it("carries the transfer data of the snapshot", () => {
    const transfer = { recipientName: "Example Recipient", nip: "5260250274", account: NRB, paymentUrl: "https://organizer.example.org/pay", payuOnly: true };
    const [fee] = derive(snapshot({ transfer, entries: [entry("2026-12-15", "Dance", 12000)] }));
    expect(fee).toMatchObject(transfer);
  });

  it("gives empty transfer data when the snapshot has none", () => {
    const [fee] = derive(snapshot({ entries: [entry("2026-12-15", "Dance", 12000)] }));
    expect(fee).toMatchObject({ recipientName: "", account: "", nip: null, paymentUrl: null, payuOnly: false });
  });

  it("settles a month when a payment covers the charge", () => {
    const [fee] = derive(snapshot({ entries: [entry("2026-12-05", "Dance", 5000), entry("2026-12-06", "Dance payment", 5000, "payment")] }));
    expect(fee).toMatchObject({ amounts: { "2026-12": 5000 }, settledMonths: ["2026-12"] });
  });

  it("takes the unpaid part only when a payment covers one of two charges", () => {
    const [fee] = derive(snapshot({ entries: [entry("2026-12-05", "Dance", 5000), entry("2026-12-07", "Dance", 7000), entry("2026-12-08", "Paid", 5000, "payment")] }));
    expect(fee).toMatchObject({ amounts: { "2026-12": 7000 }, settledMonths: [] });
  });

  it("derives nothing when a covered charge disagrees with the debt banner", () => {
    const entries = [entry("2026-12-05", "Dance", 5000), entry("2026-12-06", "Paid", 5000, "payment")];
    expect(derive(snapshot({ entries, banner: { debt: true, debtAmount: 5000 } }))).toEqual([]);
  });

  it("lets an enabled real Fee of the Account win", () => {
    const real = exampleFee({ accountId: "acc-1", title: "Dance" });
    const fees = derive(snapshot({ entries: [entry("2026-12-05", "Dance", 5000), entry("2026-12-06", "Chess", 7000)] }), [real, exampleFee({ id: "f2", accountId: "acc-1", title: "Chess" })]);
    expect(fees).toEqual([]);
  });

  it("derives a charge that no real Fee of two matches", () => {
    const fees = derive(snapshot({ entries: [entry("2026-12-05", "Dance", 5000), entry("2026-12-06", "Chess", 7000)] }), [
      exampleFee({ accountId: "acc-1", title: "Dance" }),
      exampleFee({ id: "f2", accountId: "acc-1", title: "Swimming" }),
    ]);
    expect(fees.map((fee) => fee.title)).toEqual(["Chess"]);
  });

  it("ignores a real Fee that is disabled", () => {
    const fees = derive(snapshot({ entries: [entry("2026-12-05", "Dance", 5000)] }), [exampleFee({ accountId: "acc-1", enabled: false })]);
    expect(fees).toHaveLength(1);
  });

  it("ignores a snapshot of an unknown or disabled Account", () => {
    const snap = snapshot({ entries: [entry("2026-12-05", "Dance", 5000)] });
    expect(deriveFees([snap], [], [], TODAY)).toEqual([]);
    expect(deriveFees([snap], [{ ...account("acc-1"), enabled: false }], [], TODAY)).toEqual([]);
  });

  it("uses a generic label for an unknown service", () => {
    const [fee] = derive(snapshot({ service: "other", entries: [entry("2026-12-05", "Dance", 5000)] }));
    expect(fee!.organizer).toBe("Other");
  });
});

describe("deriveFees balance-only", () => {
  const balance = (value: number | null | undefined) => snapshot({ service: "mondo", entries: [], balance: value });

  it("derives one Fee for a debt, with no due date and no account", () => {
    const [fee] = derive(balance(-15000));
    expect(fee).toMatchObject({
      id: derivedBalanceFeeId("acc-1"),
      amounts: { "2026-12": 15000 },
      dueDay: null,
      account: "",
      settledMonths: [],
      organizer: "Mondo",
    });
    expect(fee!.id).toMatch(/^ledger-balance-[0-9a-f]{12}$/);
  });

  it("takes the transfer data and the due day of a matching real Fee", () => {
    const real = exampleFee({ accountId: "acc-1", dueDay: 12, notifyDay: 5, reminderDay: 11, payerId: "AB12", exactTitle: true, nip: "5260250274" });
    const [fee] = derive(balance(-15000), [real]);
    expect(fee).toMatchObject({ recipientName: real.recipientName, account: NRB, nip: "5260250274", title: real.title, payerId: "AB12", exactTitle: true, dueDay: 12, notifyDay: 5 });
  });

  it("settles the month for a zero or positive balance", () => {
    for (const value of [0, 2500]) {
      const [fee] = derive(balance(value));
      expect(fee).toMatchObject({ amounts: {}, settledMonths: ["2026-12"] });
    }
  });

  it("derives nothing without a balance", () => {
    expect(derive(balance(null))).toEqual([]);
    expect(derive(balance(undefined))).toEqual([]);
  });
});

describe("coverCharges and assignCharge", () => {
  it("covers the oldest charge first and marks a later charge upcoming", () => {
    const covered = coverCharges(
      [entry("2026-12-20", "B", 3000), entry("2026-12-01", "A", 5000), entry("2026-11-30", "P", 5000, "payment")],
      TODAY,
    );
    expect(covered.map((item) => [item.entry.title, item.status])).toEqual([["A", "covered"], ["B", "upcoming"]]);
  });

  it("marks a past charge open", () => {
    expect(coverCharges([entry("2026-12-01", "A", 5000)], TODAY)[0]!.status).toBe("open");
  });

  it("assigns by title words when the list has more than one Fee", () => {
    const a = exampleFee({ id: "a", title: "Dance" });
    const b = exampleFee({ id: "b", title: "Chess club" });
    expect(assignCharge([a, b], { title: "Chess club December" })?.id).toBe("b");
    expect(assignCharge([a, b], { title: "Swimming" })).toBeUndefined();
    expect(assignCharge([a], { title: "Anything" })?.id).toBe("a");
    expect(assignCharge([exampleFee({ id: "c", title: "" }), b], { title: "x" })).toBeUndefined();
  });
});

describe("coverageDate", () => {
  const first = entry("2026-11-01", "A", 5000);
  const second = entry("2026-11-02", "B", 3000);
  const pay = (date: string, amount: number) => entry(date, "Payment", amount, "payment");
  const entries = [first, second, pay("2026-11-01", 3000), pay("2026-11-03", 2000), pay("2026-11-09", 3000)];

  it("gives the date of the payment that completes the charge", () => {
    expect(coverageDate(entries, [first])).toBe("2026-11-03");
  });

  it("gives the latest date when several payments complete one group", () => {
    expect(coverageDate(entries, [first, second])).toBe("2026-11-09");
  });

  it("gives null for an uncovered charge, an empty group or a payment with no valid date", () => {
    expect(coverageDate(entries.slice(0, 4), [first, second])).toBeNull();
    expect(coverageDate(entries, [])).toBeNull();
    expect(coverageDate([first, pay("", 5000)], [first])).toBeNull();
  });
});

describe("deriveFees with a due-day rule (#381)", () => {
  const charge = snapshot({ entries: [entry("2026-12-01", "Group Fee", 12000)] });
  const ruleDerive = (rules: readonly { service: string; dueDay: number }[], snap = charge) =>
    deriveFees([snap], [account("acc-1", snap.service as Account["service"])], [exampleFee({ enabled: false })], "2026-12-02", rules);

  it("uses the rule due day, not the charge day", () => {
    const [fee] = ruleDerive([{ service: "activenow", dueDay: 15 }]);
    expect(fee).toMatchObject({ dueDay: 15, notifyDay: 8, reminderDay: 15 });
  });

  it("keeps the charge day without a rule, or with a rule of another service", () => {
    expect(ruleDerive([])[0]).toMatchObject({ dueDay: 1, notifyDay: 1, reminderDay: 1 });
    expect(ruleDerive([{ service: "edusky", dueDay: 15 }])[0]).toMatchObject({ dueDay: 1 });
  });

  it("does not give a due day to a balance Fee", () => {
    const balance = snapshot({ service: "mondo", entries: [], balance: -5000 });
    const [fee] = ruleDerive([{ service: "mondo", dueDay: 15 }], balance);
    expect(fee).toMatchObject({ dueDay: null });
  });
});
