import type { Account } from "@automations/shared";
import { shortHash } from "./ledger.ts";
import type { LedgerEntry, LedgerSnapshot } from "./ledger.ts";
import type { Fee } from "./storage.ts";

/** A Fee that comes from a saved organizer ledger. It has no row in `fees`. */
export interface DerivedFee extends Fee {
  derived: true;
  /** The Service of the ledger (`activenow`, `edusky`, `mondo`). */
  service: string;
  /** Months `YYYY-MM` in which the ledger shows every charge of this Fee as covered. */
  settledMonths: string[];
}

export type ChargeStatus = "covered" | "open" | "upcoming";

export interface CoveredCharge {
  entry: LedgerEntry;
  status: ChargeStatus;
}

/** A rule that sets the due day of the Fees of one ledger Service. It holds no bank data and no personal data. */
export interface DueDayRule {
  /** The Service of the ledger, for example `activenow`. */
  service: string;
  /** 1 to 28. */
  dueDay: number;
}

/** The due day that the first rule of the Service gives, or undefined. */
export const ruleDueDay = (rules: readonly DueDayRule[], service: string): number | undefined => rules.find((rule) => rule.service === service)?.dueDay;

const LABELS: Record<string, string> = { activenow: "ActiveNow", edusky: "Edusky", mondo: "Mondo" };
const DEFAULT_REMINDER_DAY = 15;
const NOTIFY_LEAD_DAYS = 7;

/** The id of a Fee derived from a charge group. It is stable, and it is not a uuid. */
export const derivedFeeId = (accountId: string, title: string): string => `ledger-${shortHash(`${accountId}:${shortHash(title)}`)}`;

/** The id of the Fee derived from the balance of an Account. */
export const derivedBalanceFeeId = (accountId: string): string => `ledger-balance-${shortHash(accountId)}`;

/** True for the id of a derived Fee. */
export const isDerivedFeeId = (id: string): boolean => id.startsWith("ledger-");

function wordsOf(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9ąćęłńóśźż]+/i)
    .filter((word) => word.length > 0);
}

/** True when every word of the name is in the charge title. */
export function titleNames(chargeTitle: string, name: string): boolean {
  const words = wordsOf(name);
  if (words.length === 0) return false;
  const hay = chargeTitle.toLowerCase();
  return words.every((word) => hay.includes(word));
}

/** True when every word of the Fee title is in the charge title. */
export const feeMatchesCharge = (fee: Fee, chargeTitle: string): boolean => titleNames(chargeTitle, fee.title);

/** The one Fee of a list that a charge belongs to. A list of one Fee takes every charge. Else the title must match one Fee only. */
export function assignCharge(fees: readonly Fee[], charge: { title: string }): Fee | undefined {
  if (fees.length === 1) return fees[0];
  const matches = fees.filter((fee) => feeMatchesCharge(fee, charge.title));
  return matches.length === 1 ? matches[0] : undefined;
}

const chargesOldestFirst = (entries: readonly LedgerEntry[]): LedgerEntry[] =>
  entries.filter((entry) => entry.kind === "charge").sort((a, b) => a.date.localeCompare(b.date) || a.title.localeCompare(b.title));

/**
 * Gives each charge a status. Payments pay the oldest charges first. A charge that the payments do not cover
 * is `upcoming` when its date is after `today`, else `open`.
 */
export function coverCharges(entries: readonly LedgerEntry[], today: string): CoveredCharge[] {
  let pool = entries.filter((entry) => entry.kind === "payment").reduce((sum, entry) => sum + entry.amount, 0);
  return chargesOldestFirst(entries).map((entry) => {
    if (pool >= entry.amount) {
      pool -= entry.amount;
      return { entry, status: "covered" };
    }
    pool = 0;
    return { entry, status: entry.date > today ? "upcoming" : "open" };
  });
}

const PLAIN_DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The date of the first payment (oldest first) after which the payments add up to `target`, or null. */
function dateReaching(payments: readonly LedgerEntry[], target: number): string | null {
  let sum = 0;
  for (const payment of payments) {
    sum += payment.amount;
    if (sum >= target) return PLAIN_DATE.test(payment.date) ? payment.date : null;
  }
  return null;
}

const isPayment = (entry: LedgerEntry): boolean => entry.kind === "payment";

/** The sums of the charges, oldest first, up to each charge of the group. A payment sum that reaches one covers the charge. */
function targetsOf(entries: readonly LedgerEntry[], group: readonly LedgerEntry[]): number[] {
  let total = 0;
  const targets: number[] = [];
  for (const charge of chargesOldestFirst(entries)) {
    total += charge.amount;
    if (group.includes(charge)) targets.push(total);
  }
  return targets;
}

/**
 * The date on which the ledger payments covered the given charges. It uses the allocation of `coverCharges`: payments cover
 * the oldest charges first. A charge is covered by the payment that brings the sum of the payments to the sum of the
 * charges up to it. When several payments complete the group, the latest date wins. Null when a charge is not covered
 * or the completing payment has no valid date.
 */
export function coverageDate(entries: readonly LedgerEntry[], group: readonly LedgerEntry[]): string | null {
  const payments = entries.filter(isPayment).sort((a, b) => a.date.localeCompare(b.date) || a.key.localeCompare(b.key));
  const dates = targetsOf(entries, group).map((target) => dateReaching(payments, target));
  const known = dates.filter((date): date is string => date !== null);
  return known.length > 0 && known.length === dates.length ? known.reduce((a, b) => (a > b ? a : b)) : null;
}

/** True when the banner of the snapshot agrees with the open charges (so a covered charge can be trusted). */
export function bannerAgrees(snapshot: LedgerSnapshot, charges: readonly CoveredCharge[], today: string): boolean {
  const open = charges.filter((item) => item.status !== "covered" && item.entry.date <= today).reduce((sum, item) => sum + item.entry.amount, 0);
  const banner = snapshot.banner;
  if (!banner) return true;
  if (!banner.debt) return open === 0;
  return banner.debtAmount === null || banner.debtAmount === undefined || open === banner.debtAmount;
}

const labelOf = (service: string): string => LABELS[service] ?? `${service.slice(0, 1).toUpperCase()}${service.slice(1)}`;

function baseFee(account: Account, snapshot: LedgerSnapshot): Omit<DerivedFee, "id" | "title" | "dueDay" | "notifyDay" | "reminderDay" | "amounts" | "settledMonths"> {
  const transfer = snapshot.transfer;
  return {
    familyId: account.family_id,
    childId: account.child_id,
    organizer: labelOf(snapshot.service),
    recipientName: transfer?.recipientName ?? "",
    nip: transfer?.nip ?? null,
    account: transfer?.account ?? "",
    payerId: null,
    exactTitle: false,
    sourceUrl: null,
    accountId: account.id,
    enabled: true,
    paymentUrl: transfer?.paymentUrl ?? null,
    payuOnly: transfer?.payuOnly === true,
    derived: true,
    service: snapshot.service,
  };
}

interface Group {
  month: string;
  charges: CoveredCharge[];
}

const dayOfDate = (date: string): number | null => {
  const day = Number(date.slice(8, 10));
  return Number.isInteger(day) && day >= 1 && day <= 31 ? day : null;
};

/** The unpaid part of the charges. When the payments cover every charge, the full amount and `settled`. */
export function amountOfCharges(charges: readonly CoveredCharge[]): { amount: number; settled: boolean } {
  const unpaid = charges.filter((item) => item.status !== "covered").reduce((sum, item) => sum + item.entry.amount, 0);
  if (unpaid > 0) return { amount: unpaid, settled: false };
  return { amount: charges.reduce((sum, item) => sum + item.entry.amount, 0), settled: true };
}

function groupsOf(charges: readonly CoveredCharge[]): Group[] {
  const groups = new Map<string, Group>();
  for (const item of charges) {
    const month = item.entry.date.slice(0, 7);
    const group = groups.get(month) ?? { month, charges: [] };
    group.charges.push(item);
    groups.set(month, group);
  }
  return [...groups.values()].sort((a, b) => a.month.localeCompare(b.month));
}

/** The group that sets the due day: the group of the current month, else the earliest one. */
function dueGroup(groups: readonly Group[], today: string): Group {
  return groups.find((group) => group.month === today.slice(0, 7)) ?? groups[0]!;
}

export interface FeeDays {
  dueDay: number | null;
  notifyDay: number;
  reminderDay: number;
}

/** The notify day and the reminder day that follow a due day. Without a due day, the defaults. */
export function daysOfDueDay(dueDay: number | null): FeeDays {
  if (dueDay === null) return { dueDay, notifyDay: 1, reminderDay: DEFAULT_REMINDER_DAY };
  return { dueDay, notifyDay: Math.max(1, dueDay - NOTIFY_LEAD_DAYS), reminderDay: dueDay };
}

/** The due day of the group: the rule day when there is one, else the day of the earliest charge. */
function daysOfGroup(group: Group, ruleDay: number | undefined): FeeDays {
  if (ruleDay !== undefined) return daysOfDueDay(ruleDay);
  const dates = group.charges.map((item) => item.entry.date).sort();
  return daysOfDueDay(dates.length > 0 ? dayOfDate(dates[0]!) : null);
}

function feeOfTitle(account: Account, snapshot: LedgerSnapshot, charges: readonly CoveredCharge[], today: string, ruleDay: number | undefined): DerivedFee {
  const groups = groupsOf(charges);
  const amounts: Record<string, number> = {};
  const settledMonths: string[] = [];
  for (const group of groups) {
    const { amount, settled } = amountOfCharges(group.charges);
    amounts[group.month] = amount;
    if (settled) settledMonths.push(group.month);
  }
  const title = charges[0]!.entry.title;
  return { ...baseFee(account, snapshot), id: derivedFeeId(account.id, title), title, ...daysOfGroup(dueGroup(groups, today), ruleDay), amounts, settledMonths };
}

function fromEntries(account: Account, snapshot: LedgerSnapshot, realFees: readonly Fee[], today: string, ruleDay: number | undefined): DerivedFee[] {
  const charges = coverCharges(snapshot.entries, today);
  if (!bannerAgrees(snapshot, charges, today)) return [];
  const unclaimed = charges.filter((item) => !assignCharge(realFees, item.entry));
  const byTitle = new Map<string, CoveredCharge[]>();
  for (const item of unclaimed) byTitle.set(item.entry.title, [...(byTitle.get(item.entry.title) ?? []), item]);
  return [...byTitle.values()].map((list) => feeOfTitle(account, snapshot, list, today, ruleDay));
}

const overrideOf = (fee: Fee | undefined): Partial<Fee> =>
  fee
    ? {
        recipientName: fee.recipientName,
        account: fee.account,
        nip: fee.nip,
        title: fee.title,
        payerId: fee.payerId ?? null,
        exactTitle: fee.exactTitle ?? false,
        dueDay: fee.dueDay,
        notifyDay: fee.notifyDay,
        reminderDay: fee.reminderDay,
      }
    : {};

/** One Fee for the balance of an Account. A debt gives an amount for the current month, else the month is settled. */
function fromBalance(account: Account, snapshot: LedgerSnapshot, realFees: readonly Fee[], today: string): DerivedFee[] {
  if (typeof snapshot.balance !== "number") return [];
  const month = today.slice(0, 7);
  const debt = snapshot.balance < 0;
  return [
    {
      ...baseFee(account, snapshot),
      id: derivedBalanceFeeId(account.id),
      title: "balance",
      dueDay: null,
      notifyDay: 1,
      reminderDay: DEFAULT_REMINDER_DAY,
      amounts: debt ? { [month]: Math.abs(snapshot.balance) } : {},
      settledMonths: debt ? [] : [month],
      ...overrideOf(realFees[0]),
    },
  ];
}

/**
 * Derives Fees from saved ledger snapshots. A snapshot that the caller passes must be fresh and valid.
 * Entry-based ledgers (ActiveNow, Edusky) give one Fee for each Account and charge title, with an amount for each
 * month. A charge that an enabled real Fee of the Account claims (`assignCharge`) gives no derived Fee: the real Fee
 * wins, so there is no duplicate Payment. A ledger with no entries and a `balance` (Mondo) gives one Fee for the
 * current month, with the data of an enabled real Fee of the Account when there is one. No due date is invented.
 * A rule of `rules` for the Service of the ledger sets the due day of the charge Fees (`notifyDay` and `reminderDay`
 * follow it), instead of the day of the earliest charge. A balance Fee has no charge day and ignores the rules.
 */
export function deriveFees(
  snapshots: readonly LedgerSnapshot[],
  accounts: readonly Account[],
  realFees: readonly Fee[],
  today: string,
  rules: readonly DueDayRule[] = [],
): DerivedFee[] {
  return snapshots.flatMap((snapshot) => {
    const account = accounts.find((item) => item.id === snapshot.accountId && item.enabled);
    if (!account) return [];
    const own = realFees.filter((fee) => fee.enabled && fee.accountId === account.id);
    return snapshot.entries.length > 0 ? fromEntries(account, snapshot, own, today, ruleDueDay(rules, snapshot.service)) : fromBalance(account, snapshot, own, today);
  });
}
