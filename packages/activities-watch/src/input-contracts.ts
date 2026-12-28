import type { DeploymentConfig } from "@automations/shared/kody";
import { DEPLOYMENT_CONFIG_KEYS, SET_SUPABASE_API_KEY_KEYS, type Language } from "@automations/shared";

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

/** `./set-supabase-api-key`. The public key of the project: a `sb_publishable_` key, or the anon JWT. */
export interface SetSupabaseApiKeyInput {
  supabaseApiKey: string;
}

/** `./configure`. The deployment config of the package. */
export type ConfigureInput = DeploymentConfig;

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
  "./set-supabase-api-key": SET_SUPABASE_API_KEY_KEYS,
  "./configure": DEPLOYMENT_CONFIG_KEYS,
} as const satisfies Record<string, readonly string[]>;
