/**
 * Due-day rules (#381): a rule names a ledger Service and the day of the month on which its charges are due. They live in
 * the Kody package storage of `payments-watch`, never in the repository and never in Supabase. A rule has no bank data and
 * no personal data. A Fee of a ledger Service with a rule uses the rule day instead of the day of the charge.
 */
import { daysOfDueDay, derivedFeeId, ruleDueDay, type DueDayRule, type Fee, type LedgerSnapshot } from "@automations/librus-data";
import type { KodyStorage } from "@automations/shared/kody";
import { checkKeys, inputObject } from "@tomiwu/librus-watch";
import { INPUT_KEYS } from "./input-contracts.ts";
import { LEDGER_SERVICES, type LedgerState } from "./ledger-view.ts";

export type { DueDayRule } from "@automations/librus-data";

export const DUE_DAY_RULES_KEY = "due-day-rules";

export const MIN_DUE_DAY = 1;
export const MAX_DUE_DAY = 28;

const RULE_KEYS = ["service", "dueDay"];

const fail = (service: string, message: string): Error => new Error(`Due-day rule ${service}: ${message}`);

const serviceOf = (raw: unknown): string => {
  const service = typeof raw === "object" && raw !== null ? (raw as Record<string, unknown>).service : undefined;
  return typeof service === "string" ? service.trim() : "";
};

function checkDay(value: unknown, service: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < MIN_DUE_DAY || value > MAX_DUE_DAY) {
    throw fail(service, `dueDay must be a whole number from ${MIN_DUE_DAY} to ${MAX_DUE_DAY}.`);
  }
  return value;
}

/** Checks one rule and returns it in the stored form. */
function parseRule(raw: unknown): DueDayRule {
  const service = serviceOf(raw);
  if (!LEDGER_SERVICES.includes(service)) throw new Error(`A due-day rule needs a service of: ${LEDGER_SERVICES.join(", ")}.`);
  const object = raw as Record<string, unknown>;
  const unknown = Object.keys(object).filter((key) => !RULE_KEYS.includes(key));
  if (unknown.length > 0) throw fail(service, `unknown keys: ${unknown.join(", ")}.`);
  return { service, dueDay: checkDay(object.dueDay, service) };
}

function parseAll(raw: unknown): DueDayRule[] {
  if (!Array.isArray(raw)) throw new Error("rules must be a list of due-day rules.");
  const rules = raw.map(parseRule);
  const repeated = rules.map((rule) => rule.service).find((service, index, all) => all.indexOf(service) !== index);
  if (repeated !== undefined) throw fail(repeated, "the service is in the list more than once.");
  return rules;
}

/** Checks the rules and replaces the stored ones. It writes nothing when one rule fails. An empty list removes every rule. */
export async function saveDueDayRules(storage: KodyStorage, input: unknown): Promise<{ rules: DueDayRule[] }> {
  const object = inputObject(input);
  checkKeys(object, INPUT_KEYS["./set-due-day-rules"]);
  const rules = parseAll(object.rules);
  await storage.set(DUE_DAY_RULES_KEY, JSON.stringify(rules));
  return { rules };
}

function parsedText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return [];
  }
}

function storedList(stored: unknown): unknown[] {
  const value = typeof stored === "string" ? parsedText(stored) : stored;
  return Array.isArray(value) ? value : [];
}

/** The stored rules. A rule that fails the checks goes to `invalid` (its Service) and is not used. */
async function readRules(storage: Pick<KodyStorage, "get">): Promise<{ valid: DueDayRule[]; invalid: string[] }> {
  const loaded: { valid: DueDayRule[]; invalid: string[] } = { valid: [], invalid: [] };
  for (const raw of storedList(await storage.get(DUE_DAY_RULES_KEY))) {
    try {
      loaded.valid.push(parseRule(raw));
    } catch {
      loaded.invalid.push(serviceOf(raw));
    }
  }
  return loaded;
}

/** The stored rules that pass the checks. With no rule the list is empty and the charge day stays the due day. */
export async function loadDueDayRules(storage: Pick<KodyStorage, "get">): Promise<DueDayRule[]> {
  return (await readRules(storage)).valid;
}

/** The read-only view of the rules. It rejects any input key. `invalidServices` lists the stored rules that fail the checks and are not used. */
export async function dueDayRulesExport(storage: Pick<KodyStorage, "get">, input: unknown = {}): Promise<{ rules: DueDayRule[]; invalidServices: string[] }> {
  checkKeys(inputObject(input), INPUT_KEYS["./due-day-rules"]);
  const { valid, invalid } = await readRules(storage);
  return { rules: valid, invalidServices: invalid };
}

/** The derived Fee IDs of the charge titles of a snapshot. */
const chargeFeeIds = (accountId: string, snapshot: LedgerSnapshot): string[] =>
  snapshot.entries.filter((item) => item.kind === "charge").map((item) => derivedFeeId(accountId, item.title));

/** The rule due day of each derived Fee ID of one saved ledger. Empty when the Service has no rule. */
function ruleIdsOf(state: LedgerState, rules: readonly DueDayRule[]): [string, number][] {
  const snapshot = state.snapshot ?? state.saved;
  const day = snapshot === undefined ? undefined : ruleDueDay(rules, snapshot.service);
  return snapshot === undefined || day === undefined ? [] : chargeFeeIds(state.account.id, snapshot).map((id) => [id, day]);
}

/**
 * The rule due day of each derived Fee ID, read from the saved ledger of each Account, also when the ledger is not fresh
 * (a stale ledger only tells which Fee belongs to which Service). A balance Fee has no charge day and gets no rule.
 */
export const dueDayOverrides = (states: readonly LedgerState[], rules: readonly DueDayRule[]): Map<string, number> =>
  new Map(states.flatMap((state) => ruleIdsOf(state, rules)));

/** The Fee with the rule due day, and the notify day and reminder day that follow it. A Fee with no rule stays as it is. */
export function withRuleDay(fee: Fee, overrides: ReadonlyMap<string, number>): Fee {
  const day = overrides.get(fee.id);
  return day === undefined ? fee : { ...fee, ...daysOfDueDay(day) };
}
