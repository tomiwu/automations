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

/** `./upcoming`. `childId` is the UUID from `./children`. `days` is a whole number 0..60. */
export interface UpcomingInput {
  childId?: string;
  days?: number;
}

/** `./lessons` and `./calendar`. `childId` is the UUID from `./children`. */
export interface ChildInput {
  childId?: string;
}

/** `./events`. `from` and `to` are days `YYYY-MM-DD`. `since` is an ISO time. */
export interface EventsInput {
  childId?: string;
  from?: string;
  to?: string;
  since?: string;
}

/** `./stored-lessons`. `from` and `to` are days `YYYY-MM-DD`. */
export interface StoredLessonsInput {
  childId?: string;
  from?: string;
  to?: string;
}

/** `./stream-history`. `stream` is the name of one Journal stream. */
export interface StreamHistoryInput {
  stream: string;
}

/** `./configure`. The deployment config of the package. */
export type ConfigureInput = DeploymentConfig;

/** `./telegram`. A Telegram update object or the webhook envelope. The code reads it as a record and checks no key list. */
export type TelegramWebhookInput = Record<string, unknown>;

/** The keys that each export accepts. An empty list means: no input. */
export const INPUT_KEYS = {
  "./scheduled": [],
  "./login-recovery": [],
  "./upcoming": ["childId", "days"],
  "./lessons": ["childId"],
  "./calendar": ["childId"],
  "./children": [],
  "./events": ["childId", "from", "to", "since"],
  "./stored-lessons": ["childId", "from", "to"],
  "./stream-history": ["stream"],
  "./configure": DEPLOYMENT_CONFIG_KEYS,
} as const satisfies Record<string, readonly string[]>;

/** The exports that take no key list: a Telegram update (`./telegram`). */
export const OPEN_INPUT = ["./telegram"] as const;
