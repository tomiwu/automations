import { derivedBalanceFeeId, deriveFees, type DerivedFee, type Fee, type LedgerSnapshot } from "@automations/librus-data";
import type { Account, Activity, Config } from "@automations/shared";

/** What the display name of one Payment depends on. It reads only data that the ledger step already saved. */
export interface NameInput {
  account: Account;
  snapshot: LedgerSnapshot;
  /** The activities of the Config. Only the enabled ones of the same Account and Child count. */
  activities: readonly Activity[];
  childName: string;
  /** The title of the charge group (Edusky: the agreement number). Not set for a balance Fee. */
  title?: string | undefined;
  /** The real Fee that owns the payment, when there is one. */
  owner?: Fee | undefined;
}

const PLATFORMS: Record<string, string> = { activenow: "ActiveNow", edusky: "Edusky", mondo: "Mondo" };
const SEPARATOR = " - ";
const GENERIC_LABELS = new Set(["www", "app", "portal", "panel"]);

const clean = (value: string | null | undefined): string => (value ?? "").trim().replace(/\s+/g, " ");
const same = (a: string, b: string): boolean => a.toLowerCase() === b.toLowerCase();

/** The name of the platform. It is the last choice. */
export const platformName = (service: string): string => PLATFORMS[service] ?? `${service.slice(0, 1).toUpperCase()}${service.slice(1)}`;

const words = (label: string): string =>
  label
    .split(/[-_]+/)
    .filter((word) => word.length > 0)
    .map((word) => `${word.slice(0, 1).toUpperCase()}${word.slice(1)}`)
    .join(" ");

/** The labels of the host name of an origin. */
const hostLabels = (origin: string): string[] => (URL.canParse(origin) ? new URL(origin).hostname.split(".") : []);

/** The first label of the host name, as words (`example-school.edusky.example.org` gives `Example School`). */
function originLabel(origin: string, service: string): string {
  const [first = "", ...rest] = hostLabels(origin);
  const specific = rest.length >= 2 && !GENERIC_LABELS.has(first) && !same(first, service);
  return specific ? words(first) : "";
}

/** True for a text that must never be a display name: a child name, a payer ID or an agreement number. */
function forbidden(input: NameInput, name: string): boolean {
  const numbers = input.snapshot.service === "edusky" ? input.snapshot.entries.map((entry) => entry.title) : [];
  const blocked = [input.childName, input.owner?.payerId ?? "", ...numbers];
  return blocked.some((text) => clean(text) !== "" && same(clean(text), name));
}

/** The first text that is not blank and not forbidden, or an empty text. */
const firstUsable = (input: NameInput, names: readonly (string | null | undefined)[]): string =>
  names.map(clean).find((name) => name !== "" && !forbidden(input, name)) ?? "";

/** The organizer name: the saved ledger name, and for Edusky the transfer recipient and the host name. */
function organizerName(input: NameInput): string {
  const { snapshot, account } = input;
  const edusky = snapshot.service === "edusky";
  return firstUsable(input, [snapshot.display?.organizerName, edusky ? snapshot.transfer?.recipientName : null, edusky ? originLabel(account.origin, "edusky") : null]);
}

/** The names of the enabled activities of the Account and its Child, each name once. */
function activityNames(input: NameInput): string[] {
  const names = input.activities
    .filter((activity) => activity.enabled && activity.account_id === input.account.id && activity.child_id === input.account.child_id)
    .map((activity) => clean(activity.name))
    .filter((name) => name !== "" && !forbidden(input, name));
  return names.filter((name, index) => names.findIndex((other) => same(other, name)) === index);
}

/** True when every word of the activity name is in the title. */
function namedIn(title: string, name: string): boolean {
  const words = name.toLowerCase().split(/[^a-z0-9ąćęłńóśźż]+/i).filter((word) => word.length > 0);
  const text = title.toLowerCase();
  return words.length > 0 && words.every((word) => text.includes(word));
}

/** The one activity name that can be selected: the only one, or the only one that the charge title names. */
function activityName(input: NameInput): string {
  const names = activityNames(input);
  if (names.length <= 1) return names[0] ?? "";
  const matches = names.filter((name) => namedIn(input.title ?? "", name));
  return matches.length === 1 ? matches[0]! : "";
}

/** The course title that the ledger saved for the charge group, or the selected activity name. */
function courseName(input: NameInput): string {
  const course = input.title === undefined ? undefined : input.snapshot.display?.courses?.[input.title];
  return firstUsable(input, [course]) || activityName(input);
}

/** `Organizer - Course`, or one of them. The course is added only when it differs from the organizer name. */
function joinNames(organizer: string, course: string): string {
  if (organizer === "") return course;
  return course === "" || same(organizer, course) ? organizer : `${organizer}${SEPARATOR}${course}`;
}

/** The charge title of an ActiveNow charge group. */
const chargeTitle = (input: NameInput): string => (input.snapshot.service === "activenow" ? firstUsable(input, [input.title]) : "");

/**
 * The name of the Payment for the parent. Order: the organizer of the real Fee that owns the payment; the organizer name
 * of the ledger (Edusky: the transfer recipient, then the first label of the origin) with the course or the one selected
 * activity added; the activity alone; for ActiveNow the charge title; the platform name only when nothing else is known.
 * It never guesses between several activities. It never returns an agreement number, a payer ID or a child name.
 */
export function displayNameOf(input: NameInput): string {
  const owner = firstUsable(input, [input.owner?.organizer]);
  if (owner !== "") return owner;
  return joinNames(organizerName(input), courseName(input)) || chargeTitle(input) || platformName(input.snapshot.service);
}

/** The enabled real Fee of the Account that owns the balance Fee (the balance Fee takes its data). */
const ownerOf = (fee: DerivedFee, account: Account, realFees: readonly Fee[]): Fee | undefined =>
  fee.id === derivedBalanceFeeId(account.id) ? realFees.find((real) => real.enabled && real.accountId === account.id) : undefined;

function nameFee(fee: DerivedFee, config: Config, snapshots: readonly LedgerSnapshot[], realFees: readonly Fee[]): DerivedFee {
  const account = config.accounts.find((item) => item.id === fee.accountId);
  const snapshot = snapshots.find((item) => item.accountId === fee.accountId);
  if (!account || !snapshot) return fee;
  const childName = config.children.find((child) => child.id === account.child_id)?.name ?? "";
  const title = fee.id === derivedBalanceFeeId(account.id) ? undefined : fee.title;
  const organizer = displayNameOf({ account, snapshot, activities: config.activities, childName, title, owner: ownerOf(fee, account, realFees) });
  return { ...fee, organizer };
}

/**
 * `deriveFees` with the display name in `organizer`. Nothing else changes: the Fee ID, the title and so the payment ID
 * and the QR title stay as `deriveFees` makes them. The scheduled run, `listEffectiveFees` and `./preview-payments` all use it.
 */
export function deriveNamedFees(snapshots: readonly LedgerSnapshot[], config: Config, realFees: readonly Fee[], today: string): DerivedFee[] {
  return deriveFees(snapshots, config.accounts, realFees, today).map((fee) => nameFee(fee, config, snapshots, realFees));
}
