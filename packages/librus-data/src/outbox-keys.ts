import type { OutboxEntry, StorageAdapter } from "./storage.ts";

/** The kinds of Outbox entry that payments-watch makes. Each has one key shape. */
export const PAYMENT_NOTICE_TYPES = [
  "payment",
  "payment-reminder",
  "ledger-failure",
  "page-failure",
  "fetch-cap",
  "refund-check",
  "cancel-notice",
  "cancel-edit",
  "debt-alert",
] as const;

export type PaymentNoticeType = (typeof PAYMENT_NOTICE_TYPES)[number];

/** The key prefix of each type. The parts follow, joined with `:`. `payments-notice:` is only for payments-watch. */
const PREFIX: Record<PaymentNoticeType, string> = {
  payment: "payment:",
  "payment-reminder": "payment:",
  "ledger-failure": "failure:ledger:",
  "page-failure": "payments-notice:failure:",
  "fetch-cap": "payments-notice:fetch-cap:",
  "refund-check": "refund-check:",
  "cancel-notice": "cancel-notice:",
  "cancel-edit": "cancel-edit:",
  "debt-alert": "debt-alert:",
};

/** The Outbox key of a payments-watch entry. The `parts` are the IDs, the day and the chat ID, in key order. */
export function paymentNoticeKey(type: PaymentNoticeType, parts: readonly string[]): string {
  return `${PREFIX[type]}${parts.join(":")}${type === "payment-reminder" ? ":reminder" : ""}`;
}

/** The old key shapes. New entries never use them, but queued entries can. */
const LEGACY: readonly (readonly [RegExp, PaymentNoticeType])[] = [[/^fetch-cap:/, "fetch-cap"]];

const CURRENT: readonly (readonly [RegExp, PaymentNoticeType])[] = [
  [/^payment:[^:]+:[^:]+:reminder$/, "payment-reminder"],
  [/^payment:[^:]+:[^:]+$/, "payment"],
  [/^failure:ledger:/, "ledger-failure"],
  [/^payments-notice:failure:/, "page-failure"],
  [/^payments-notice:fetch-cap:/, "fetch-cap"],
  [/^refund-check:/, "refund-check"],
  [/^cancel-notice:/, "cancel-notice"],
  [/^cancel-edit:/, "cancel-edit"],
  [/^debt-alert:/, "debt-alert"],
];

/**
 * Who delivers an Outbox key. `legacy-failure` is `failure:<id>:...`: an old payments-watch page failure when `<id>` is a
 * Fee ID, else the failure of another watcher. Only the Fee IDs can tell.
 */
export type OutboxClass =
  | { owner: "payments-watch"; type: PaymentNoticeType }
  | { owner: "other" }
  | { owner: "legacy-failure"; id: string };

/** The one classifier for all Outbox keys of payments-watch, new and legacy. */
export function classifyOutboxKey(key: string): OutboxClass {
  const found = [...CURRENT, ...LEGACY].find(([pattern]) => pattern.test(key));
  if (found) return { owner: "payments-watch", type: found[1] };
  const id = /^failure:([^:]+):/.exec(key)?.[1];
  return id ? { owner: "legacy-failure", id } : { owner: "other" };
}

export interface SplitOutbox {
  payments: OutboxEntry[];
  others: OutboxEntry[];
}

/** Splits entries by delivery owner. It reads the Fees only when a legacy `failure:<id>` entry is in the list. */
export async function splitOutbox(storage: StorageAdapter, familyId: string, entries: readonly OutboxEntry[]): Promise<SplitOutbox> {
  const classes = entries.map((entry) => classifyOutboxKey(entry.key));
  const feeIds = classes.some((item) => item.owner === "legacy-failure")
    ? new Set((await storage.listFees(familyId)).map((fee) => fee.id))
    : new Set<string>();
  const result: SplitOutbox = { payments: [], others: [] };
  entries.forEach((entry, index) => {
    const item = classes[index]!;
    const mine = item.owner === "payments-watch" || (item.owner === "legacy-failure" && feeIds.has(item.id));
    (mine ? result.payments : result.others).push(entry);
  });
  return result;
}

/** The queued entries of the Family that one owner delivers: the payment ones, or all the others. */
export async function pendingFor(storage: StorageAdapter, familyId: string, owner: "payments-watch" | "other"): Promise<OutboxEntry[]> {
  const split = await splitOutbox(storage, familyId, await storage.pendingNotifications(familyId));
  return owner === "payments-watch" ? split.payments : split.others;
}

export type OutboxProducerOwner = "librus-watch" | "activities-watch" | "payments-watch" | "librus-data";

/** One production file that writes the Outbox, with its owner and the key prefixes it makes. */
export interface OutboxProducer {
  file: string;
  owner: OutboxProducerOwner;
  /** The key prefixes. A payments-watch producer lists payment types instead. */
  prefixes?: readonly string[];
  types?: readonly PaymentNoticeType[];
}

/**
 * The registry of the production files that call `enqueueNotification` or `enqueueNotifications`. A test scans the
 * code and fails when a file writes the Outbox and is not here. A new payment type needs a row in `PREFIX` too.
 */
export const OUTBOX_PRODUCERS: readonly OutboxProducer[] = [
  { file: "packages/librus-watch/src/engine.ts", owner: "librus-watch", prefixes: ["<scope>:"] },
  { file: "packages/librus-watch/src/morning-report.ts", owner: "librus-watch", prefixes: ["report:"] },
  { file: "packages/librus-watch/src/run.ts", owner: "librus-watch", prefixes: ["failure:"] },
  { file: "packages/activities-watch/src/engine.ts", owner: "activities-watch", prefixes: ["<scope>:"] },
  { file: "packages/activities-watch/src/run.ts", owner: "activities-watch", prefixes: ["failure:"] },
  { file: "packages/librus-data/src/migration.ts", owner: "librus-data", prefixes: ["<imported>"] },
  { file: "packages/payments-watch/src/payment-outbox.ts", owner: "payments-watch", types: PAYMENT_NOTICE_TYPES },
];

/** The production files that send to Telegram (messages, photos and edits), and who owns each. */
export const TELEGRAM_SENDERS: readonly { file: string; owner: OutboxProducerOwner }[] = [
  { file: "packages/librus-watch/src/deliver.ts", owner: "librus-watch" },
  { file: "packages/librus-watch/src/telegram-document.ts", owner: "librus-watch" },
  { file: "packages/librus-watch/src/entry/common.ts", owner: "librus-watch" },
  { file: "packages/activities-watch/src/entry/common.ts", owner: "activities-watch" },
  { file: "packages/payments-watch/src/entry/common.ts", owner: "payments-watch" },
  { file: "packages/payments-watch/src/payment-delivery.ts", owner: "payments-watch" },
  { file: "packages/payments-watch/src/debt-delivery.ts", owner: "payments-watch" },
  { file: "packages/payments-watch/src/cancel-edit.ts", owner: "payments-watch" },
  { file: "packages/payments-watch/src/callback.ts", owner: "payments-watch" },
  { file: "packages/payments-watch/src/notifier.ts", owner: "payments-watch" },
  { file: "packages/payments-watch/src/telegram-photo.ts", owner: "payments-watch" },
];
