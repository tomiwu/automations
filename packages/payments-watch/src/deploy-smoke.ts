import type { Fee } from "@automations/librus-data";
import { localDate } from "@automations/shared";
import { checkKeys, inputObject, withFetches, type ExportDeps } from "@tomiwu/librus-watch";
import { consecutiveScheduledFailures, readScheduledOutcomes } from "./scheduled-outcomes.ts";
import { storedPaymentsExport } from "./stored-payments.ts";
import type { CounterStore } from "./organizer-cancel.ts";

export type DeploySmokeDiagnosis =
  | "no_fee_rows"
  | "all_fees_disabled"
  | "before_notify_day"
  | "no_amount_for_month"
  | "check_missing";

export interface DeploySmokeExport {
  timezone: string;
  month: string;
  feeCount: number;
  enabledFeeCount: number;
  paymentHeadCount: number;
  lastSavedAt: Record<string, string | null>;
  childrenWithEnabledFee: string[];
  diagnosis: DeploySmokeDiagnosis[];
  scheduledConsecutiveFailures: number;
  scheduledAlert?: "two_failures_in_a_row";
}

export interface DeploySmokeDeps extends ExportDeps {
  outcomes: CounterStore;
}

function configAmount(fee: Fee, month: string): boolean {
  return fee.amounts[month] !== undefined && fee.amounts[month]! > 0;
}

function childrenWithEnabledFees(fees: readonly Fee[]): string[] {
  return [...new Set(fees.filter((fee) => fee.enabled).map((fee) => fee.childId))].sort();
}

function feeRowDiagnosis(fees: readonly Fee[], enabled: readonly Fee[]): DeploySmokeDiagnosis[] {
  const codes: DeploySmokeDiagnosis[] = [];
  if (fees.length === 0) codes.push("no_fee_rows");
  if (fees.length > 0 && enabled.length === 0) codes.push("all_fees_disabled");
  return codes;
}

function paymentHeadDiagnosis(enabled: readonly Fee[], month: string, day: number, paymentHeadCount: number): DeploySmokeDiagnosis[] {
  if (enabled.length === 0 || paymentHeadCount > 0) return [];
  if (enabled.every((fee) => day < fee.notifyDay)) return ["before_notify_day"];
  if (enabled.every((fee) => !configAmount(fee, month))) return ["no_amount_for_month"];
  return [];
}

function checkDiagnosis(fees: readonly Fee[], lastSavedAt: Record<string, string | null>): DeploySmokeDiagnosis[] {
  const missing = childrenWithEnabledFees(fees).some((childId) => lastSavedAt[childId] === null);
  return missing ? ["check_missing"] : [];
}

function diagnose(
  fees: readonly Fee[],
  enabled: readonly Fee[],
  month: string,
  day: number,
  paymentHeadCount: number,
  lastSavedAt: Record<string, string | null>,
): DeploySmokeDiagnosis[] {
  return [
    ...new Set([
      ...feeRowDiagnosis(fees, enabled),
      ...paymentHeadDiagnosis(enabled, month, day, paymentHeadCount),
      ...checkDiagnosis(fees, lastSavedAt),
    ]),
  ];
}

/**
 * Read-only post-deploy smoke: Fee counts, payment heads of the current month, `lastSavedAt` per Child, diagnosis
 * codes and scheduled-check streak. It prints no personal data and no secrets.
 */
export async function deploySmokeExport(
  deps: DeploySmokeDeps,
  input: unknown = {},
): Promise<DeploySmokeExport & { fetches?: { total: number; hosts: Record<string, number> } }> {
  const object = inputObject(input);
  checkKeys(object, ["month"]);
  const fees = await deps.storage.listFees(deps.familyId);
  const enabled = fees.filter((fee) => fee.enabled);
  const stored = await storedPaymentsExport(deps, object);
  const day = Number(localDate(deps.runtime.now(), stored.timezone).slice(8));
  const outcomes = await readScheduledOutcomes(deps.outcomes);
  const scheduledConsecutiveFailures = consecutiveScheduledFailures(outcomes);
  const diagnosis = diagnose(fees, enabled, stored.month, day, stored.payments.length, stored.lastSavedAt);
  const body: DeploySmokeExport = {
    timezone: stored.timezone,
    month: stored.month,
    feeCount: fees.length,
    enabledFeeCount: enabled.length,
    paymentHeadCount: stored.payments.length,
    lastSavedAt: stored.lastSavedAt,
    childrenWithEnabledFee: childrenWithEnabledFees(fees),
    diagnosis,
    scheduledConsecutiveFailures,
    ...(scheduledConsecutiveFailures >= 2 ? { scheduledAlert: "two_failures_in_a_row" as const } : {}),
  };
  return withFetches(deps, body);
}