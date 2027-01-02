import type { DeploymentConfig } from "@automations/shared/kody";
import { DEPLOYMENT_CONFIG_KEYS } from "@automations/shared";

// The input contract of every export of this package (#330). Kody `search` shows only the JSDoc of the default
// function of an entry file. The JSDoc of each entry must list the same keys as `INPUT_KEYS` below, and the export code
// checks its input against `INPUT_KEYS`. `tools/dev-checks/src/export-contracts.test.ts` checks both.

/** An export that takes no input. Give `{}` or nothing. */
export type NoInput = Record<string, never>;

/**
 * The input type of a Kody job entry. Kody calls a job with `Record<string, unknown>`, so a job cannot use `NoInput`
 * as its parameter type. The job rejects any key at run time with `checkKeys`.
 */
export type JobInput = Record<string, unknown>;

/** `./stored-payments`. `childId` is the UUID from `./children` of `@tomiwu/librus-watch`. `month` is `YYYY-MM`. */
export interface StoredPaymentsInput {
  childId?: string;
  month?: string;
}

/** `./payment-qr`. `childIds` are UUIDs from `./children` of `@tomiwu/librus-watch`. Without `childIds`: every Child of the Family. */
export interface PaymentQrInput {
  childIds?: string[];
}

/** `./deploy-smoke`. `month` is `YYYY-MM`. */
export interface DeploySmokeInput {
  month?: string;
}

/** `./payments-consistency`. `month` is `YYYY-MM`. */
export interface PaymentsConsistencyInput {
  month: string;
}

/** `./set-dashboard-read-journal`. */
export interface SetDashboardReadJournalInput {
  dashboardReadJournal: boolean;
}

/** `./set-debt-alerts`. */
export interface SetDebtAlertsInput {
  debtAlertsEnabled: boolean;
}

/** `./transfer-profiles`. */
export type TransferProfilesInput = NoInput;

/** `./set-transfer-profiles`. Each profile is an object with the keys of `TransferProfile` (`transfer-profiles.ts`). */
export interface SetTransferProfilesInput {
  profiles: Record<string, unknown>[];
}

/** `./due-day-rules`. */
export type DueDayRulesInput = NoInput;

/** `./set-due-day-rules`. Each rule is `{ service, dueDay }` (`due-day-rules.ts`). */
export interface SetDueDayRulesInput {
  rules: Record<string, unknown>[];
}

/** `./configure`. The deployment config of the package, and the Dashboard allowlist. */
export interface ConfigureInput extends DeploymentConfig {
  allowlist?: { user: string; tokenDigest: string }[];
}

/** `./telegram-update`. A Telegram update object or the webhook envelope. The code reads it as a record and checks no key list. */
export type TelegramUpdateInput = Record<string, unknown>;

/** The keys that each export accepts. An empty list means: no input. */
export const INPUT_KEYS = {
  "./scheduled": [],
  "./scheduled-smoke": [],
  "./configure": [...DEPLOYMENT_CONFIG_KEYS, "allowlist"],
  "./stored-payments": ["childId", "month"],
  "./payment-qr": ["childIds"],
  "./preview-payments": [],
  "./deploy-smoke": ["month"],
  "./payments-consistency": ["month"],
  "./set-dashboard-read-journal": ["dashboardReadJournal"],
  "./set-debt-alerts": ["debtAlertsEnabled"],
  "./transfer-profiles": [],
  "./set-transfer-profiles": ["profiles"],
  "./due-day-rules": [],
  "./set-due-day-rules": ["rules"],
} as const satisfies Record<string, readonly string[]>;

/** The exports that take no key list: a `Request` (`./app`) and a Telegram update (`./telegram-update`). */
export const OPEN_INPUT = ["./app", "./telegram-update"] as const;
