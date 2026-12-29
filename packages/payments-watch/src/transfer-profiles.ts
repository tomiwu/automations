/**
 * Private transfer profiles (#363): the bank-transfer data of one organizer Account. They live in the Kody package
 * storage of `payments-watch`, never in the repository and never in Supabase. The functions here check a profile when
 * it is saved and when it is loaded. An error names the Account ID and never the NRB.
 */
import { isValidNip, isValidNrb } from "@automations/shared";
import type { KodyStorage } from "@automations/shared/kody";
import { checkKeys, inputObject } from "@tomiwu/librus-watch";
import { INPUT_KEYS } from "./input-contracts.ts";

export const TRANSFER_PROFILES_KEY = "transfer-profiles";

/** The placeholders of a title template, without the braces. */
const PLACEHOLDERS: readonly string[] = ["childName", "payerId", "group", "monthName", "MM/YYYY"];

/** One `{name}` placeholder of a title template. */
export const PLACEHOLDER = /\{([^{}]*)\}/g;

export interface TransferProfile {
  accountId: string;
  recipientName: string;
  /** 26 digits, with a correct checksum. */
  nrb: string;
  nip?: string | undefined;
  titleTemplate: string;
  payerId?: string | undefined;
  group?: string | undefined;
  recipientConfirmed: boolean;
  titleConfirmed: boolean;
  source?: string | undefined;
  validFrom?: string | undefined;
  checkedAt?: string | undefined;
}

/** What `./transfer-profiles` and `./set-transfer-profiles` return for one profile. It holds no transfer data but the last 4 digits. */
export interface TransferProfileSummary {
  accountId: string;
  recipientConfirmed: boolean;
  titleConfirmed: boolean;
  nrbLast4: string;
}

export interface LoadedProfiles {
  valid: TransferProfile[];
  /** The Account IDs of the stored profiles that fail the checks. They are not used. */
  invalid: string[];
}

const PROFILE_KEYS = [
  "accountId", "recipientName", "nrb", "nip", "titleTemplate", "payerId", "group", "recipientConfirmed", "titleConfirmed", "source", "validFrom", "checkedAt",
];

const fail = (id: string, message: string): Error => new Error(`Transfer profile ${id}: ${message}`);

function requiredText(object: Record<string, unknown>, key: string, id: string): string {
  const value = object[key];
  if (typeof value !== "string" || value.trim() === "") throw fail(id, `${key} must be a text that is not empty.`);
  return value.trim();
}

function optionalText(object: Record<string, unknown>, key: string, id: string): string | undefined {
  const value = object[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw fail(id, `${key} must be a text.`);
  return value.trim() === "" ? undefined : value.trim();
}

function flag(object: Record<string, unknown>, key: string, id: string): boolean {
  const value = object[key];
  if (typeof value !== "boolean") throw fail(id, `${key} must be true or false.`);
  return value;
}

function nrbOf(object: Record<string, unknown>, id: string): string {
  const nrb = requiredText(object, "nrb", id).replace(/\s+/g, "");
  if (!isValidNrb(nrb)) throw fail(id, "nrb must have 26 digits and a correct checksum.");
  return nrb;
}

function nipOf(object: Record<string, unknown>, id: string): string | undefined {
  const nip = optionalText(object, "nip", id)?.replace(/\s+/g, "");
  if (nip !== undefined && !isValidNip(nip)) throw fail(id, "nip must have 10 digits and a correct checksum.");
  return nip;
}

function templateOf(object: Record<string, unknown>, id: string): string {
  const template = requiredText(object, "titleTemplate", id);
  const unknown = [...template.matchAll(PLACEHOLDER)].map((match) => match[1] ?? "").filter((name) => !PLACEHOLDERS.includes(name));
  if (unknown.length > 0 || /[{}]/.test(template.replace(PLACEHOLDER, ""))) {
    throw fail(id, `titleTemplate may use only these placeholders: ${PLACEHOLDERS.map((name) => `{${name}}`).join(", ")}.`);
  }
  return template;
}

function checkProfileKeys(object: Record<string, unknown>, id: string): void {
  const unknown = Object.keys(object).filter((key) => !PROFILE_KEYS.includes(key));
  if (unknown.length > 0) throw fail(id, `unknown keys: ${unknown.join(", ")}.`);
}

const accountIdOf = (raw: unknown): string | undefined => {
  const id = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).accountId : undefined;
  return typeof id === "string" && id.trim() !== "" ? id.trim() : undefined;
};

/** Checks one profile and returns it in the stored form. */
function parseTransferProfile(raw: unknown): TransferProfile {
  const accountId = accountIdOf(raw);
  if (accountId === undefined) throw new Error("A transfer profile needs an accountId that is a text that is not empty.");
  const object = raw as Record<string, unknown>;
  checkProfileKeys(object, accountId);
  return {
    accountId,
    recipientName: requiredText(object, "recipientName", accountId),
    nrb: nrbOf(object, accountId),
    nip: nipOf(object, accountId),
    titleTemplate: templateOf(object, accountId),
    payerId: optionalText(object, "payerId", accountId),
    group: optionalText(object, "group", accountId),
    recipientConfirmed: flag(object, "recipientConfirmed", accountId),
    titleConfirmed: flag(object, "titleConfirmed", accountId),
    source: optionalText(object, "source", accountId),
    validFrom: optionalText(object, "validFrom", accountId),
    checkedAt: optionalText(object, "checkedAt", accountId),
  };
}

const summaryOf = (profile: TransferProfile): TransferProfileSummary => ({
  accountId: profile.accountId,
  recipientConfirmed: profile.recipientConfirmed,
  titleConfirmed: profile.titleConfirmed,
  nrbLast4: profile.nrb.slice(-4),
});

function parseAll(raw: unknown): TransferProfile[] {
  if (!Array.isArray(raw)) throw new Error("profiles must be a list of transfer profiles.");
  const profiles = raw.map(parseTransferProfile);
  const ids = profiles.map((profile) => profile.accountId);
  const repeated = ids.find((id, index) => ids.indexOf(id) !== index);
  if (repeated !== undefined) throw fail(repeated, "the accountId is in the list more than once.");
  return profiles;
}

/**
 * Checks the profiles and replaces the stored ones. It writes nothing when one profile fails. It returns the safe
 * summary of each profile.
 */
export async function saveTransferProfiles(storage: KodyStorage, input: unknown): Promise<{ profiles: TransferProfileSummary[] }> {
  const object = inputObject(input);
  checkKeys(object, INPUT_KEYS["./set-transfer-profiles"]);
  const profiles = parseAll(object.profiles);
  await storage.set(TRANSFER_PROFILES_KEY, JSON.stringify(profiles));
  return { profiles: profiles.map(summaryOf) };
}

const listOf = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);

function storedList(stored: unknown): unknown[] {
  if (stored == null || stored === "") return [];
  try {
    return listOf(typeof stored === "string" ? JSON.parse(stored) : stored);
  } catch {
    // The parser message can quote the text, and the text holds the NRB. Do not pass it on.
    return [];
  }
}

/** Reads the stored profiles. A profile that fails the checks goes to `invalid` and is not used. An entry without an Account ID is skipped. */
export async function loadTransferProfiles(storage: Pick<KodyStorage, "get">): Promise<LoadedProfiles> {
  const loaded: LoadedProfiles = { valid: [], invalid: [] };
  for (const raw of storedList(await storage.get(TRANSFER_PROFILES_KEY))) {
    const id = accountIdOf(raw);
    if (id === undefined) continue;
    try {
      loaded.valid.push(parseTransferProfile(raw));
    } catch {
      loaded.invalid.push(id);
    }
  }
  return loaded;
}

/** The read-only view: for each profile the Account ID, the two flags and the last 4 digits of the NRB. It rejects any input key. */
export async function transferProfilesExport(storage: Pick<KodyStorage, "get">, input: unknown = {}): Promise<{ profiles: TransferProfileSummary[]; invalidAccountIds: string[] }> {
  checkKeys(inputObject(input), INPUT_KEYS["./transfer-profiles"]);
  const { valid, invalid } = await loadTransferProfiles(storage);
  return { profiles: valid.map(summaryOf), invalidAccountIds: invalid };
}
