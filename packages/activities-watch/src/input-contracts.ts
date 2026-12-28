import { DEPLOYMENT_CONFIG_KEYS, type Language } from "@automations/shared";

// The input contract of every export of this package (#330). Kody `search` shows only the JSDoc of the default
// function of an entry file. The JSDoc of each entry must list the same keys as `INPUT_KEYS` below, and the export code
// checks its input against `INPUT_KEYS`. `tools/dev-checks/src/export-contracts.test.ts` checks both.

/** An export that takes no input. Give `{}` or nothing. */
export type NoInput = Record<string, never>;

/** `./stored-sessions`. `childId` is the UUID from `./children` of `@tomiwu/librus-watch`. `from` and `to` are days `YYYY-MM-DD`. */
export interface StoredSessionsInput {
  childId?: string;
  from?: string;
  to?: string;
}

/** `./after-school`. `day` is a day `YYYY-MM-DD`. */
export interface AfterSchoolInput {
  childId: string;
  day: string;
  language?: Language;
}

/** `./activenow-ledger`. `monthsBack` is a whole number 1..6. */
export interface ActivenowLedgerInput {
  monthsBack?: number;
}

/** `./configure`. The deployment config of the package. */
export interface ConfigureInput {
  supabaseUrl: string;
  familyId: string;
  credentialKey: string;
  activenowCacheHours?: number;
  fetchReserve?: number;
  paymentPhotos?: boolean;
  dashboardReadJournal?: boolean;
  remindersEnabled?: boolean;
}

/** The keys that each export accepts. An empty list means: no input. */
export const INPUT_KEYS = {
  "./scheduled": [],
  "./sessions": [],
  "./stored-sessions": ["childId", "from", "to"],
  "./after-school": ["childId", "day", "language"],
  "./activenow-billing-shape": [],
  "./activenow-ledger": ["monthsBack"],
  "./edusky-billing-shape": [],
  "./mondo-billing-shape": [],
  "./configure": DEPLOYMENT_CONFIG_KEYS,
} as const satisfies Record<string, readonly string[]>;
