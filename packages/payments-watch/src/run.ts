import type { Fee, StorageAdapter } from "@automations/librus-data";
import { isFetchCapError, type Runtime } from "@automations/shared";
import { deliverPending, type Messenger } from "@tomiwu/librus-watch";
import { editCancelledMessages } from "./cancel-edit.ts";
import type { Notifier, TelegramClient } from "./notifier.ts";
import { deliverPaymentPhotos, withoutPaymentEntries } from "./payment-delivery.ts";
import { retirePaymentEntries } from "./payment-outbox.ts";
import { recordSent } from "./sent-journal.ts";
import { runPayments } from "./engine.ts";
import type { FeeSource } from "./fee-source.ts";
import type { CounterStore } from "./organizer-cancel.ts";

export interface RunDeps {
  runtime: Runtime;
  /**
   * The only switch for scheduled payment notifications (deployment config `remindersEnabled`). Off or missing: the run
   * stores Payments, retires the queued payment entries, and makes no Telegram call (no send and no edit). The messages of
   * the other watchers stay in the Outbox. `paymentPhotos` (`sendQr`) only picks the format when this is on.
   */
  remindersEnabled?: boolean;
  storage: StorageAdapter;
  messenger: Messenger;
  familyId: string;
  source: FeeSource;
  /** The package storage for the counters of the Organizer cancel. Without it, an Organizer page cancels nothing. */
  counters?: CounterStore;
  /**
   * With a Notifier, the Payment Notifications and reminders go out as QR photos with Paid and Skip, and the text
   * delivery does not see them. Without it, they go out as text (the old path).
   */
  notifier?: Notifier;
  /** With a client, the sent QR messages of a cancelled Payment are edited (payments contract v0.2 section 3b, PC4). */
  client?: TelegramClient;
  /** When true, the watcher writes the Journal only (the `payments` table is read-only). */
  journalPrimary?: boolean;
  /** Send QR photos when the rules allow it. When false, each Payment entry goes as text with the buttons. Default true. */
  sendQr?: boolean;
  /** Fees that the ledger pass derived from fresh saved ledgers. Only with `journalPrimary`. */
  derivedFees?: readonly Fee[];
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Sends the Payment photos. Returns the sent keys; a failure goes to `failures`. */
async function deliverPhotos(deps: RunDeps, storage: StorageAdapter, failures: string[]): Promise<string[]> {
  if (!deps.notifier) return [];
  try {
    const { sent, failure } = await deliverPaymentPhotos({
      storage,
      familyId: deps.familyId,
      notifier: deps.notifier,
      log: (m) => deps.runtime.log("info", m),
      sendQr: deps.sendQr,
      journalPrimary: deps.journalPrimary,
      now: () => deps.runtime.now(),
    });
    if (failure !== undefined) failures.push(`photos: ${messageOf(failure)}`);
    return sent;
  } catch (error) {
    failures.push(`photos: ${messageOf(error)}`);
    return [];
  }
}

/**
 * Edits the QR messages of the cancelled Payments. A failure goes to `failures`. With reminders off, it only records the
 * cancels as seen, so no old edit or notice goes out when reminders are turned on.
 */
async function editCancelled(deps: RunDeps, failures: string[]): Promise<void> {
  if (deps.remindersEnabled && !deps.client) return;
  try {
    await editCancelledMessages({
      storage: deps.storage,
      familyId: deps.familyId,
      client: deps.remindersEnabled ? deps.client : undefined,
      remindersEnabled: deps.remindersEnabled,
      log: (m) => deps.runtime.log("warn", m),
    });
  } catch (error) {
    failures.push(`cancel edit: ${messageOf(error)}`);
  }
}

/**
 * Logs each failure. A failure on the Kody fetch limit is a warning, not a failure of the pass: the next pass
 * does the work again. Returns the other failures.
 */
function reportFailures(runtime: Runtime, failures: readonly string[]): string[] {
  for (const failure of failures) {
    runtime.log(isFetchCapError(failure) ? "warn" : "error", isFetchCapError(failure) ? `fetch cap: ${failure}` : failure);
  }
  return failures.filter((failure) => !isFetchCapError(failure));
}

/** Runs the Payment engine. A failure goes to `failures`. */
async function runEngine(deps: RunDeps, failures: string[]): Promise<void> {
  try {
    await runPayments({
      familyId: deps.familyId,
      storage: deps.storage,
      source: deps.source,
      now: deps.runtime.now(),
      counters: deps.counters,
      journalPrimary: deps.journalPrimary,
      derivedFees: deps.derivedFees,
      remindersEnabled: deps.remindersEnabled,
    });
  } catch (error) {
    failures.push(`payments: ${messageOf(error)}`);
  }
}

/** Reminders off: retires the queued payment entries without a send. The entries of the other watchers stay. */
async function retireQueued(deps: RunDeps, failures: string[]): Promise<void> {
  try {
    const count = await retirePaymentEntries(deps.storage, deps.familyId);
    deps.runtime.log("info", `reminders off: retired=${count}`);
  } catch (error) {
    failures.push(`retire: ${messageOf(error)}`);
  }
}

/** Sends the Outbox. The Payment entries go as photos or texts with buttons; all other entries go as text. */
async function deliverAll(deps: RunDeps, failures: string[]): Promise<void> {
  const { runtime, storage, familyId } = deps;
  const delivered: string[] = await deliverPhotos(deps, storage, failures);
  const textStorage = deps.notifier ? withoutPaymentEntries(storage) : storage;
  const watching: StorageAdapter = {
    ...textStorage,
    markDeliveredMany: async (keys) => {
      await storage.markDeliveredMany(keys);
      delivered.push(...keys);
    },
  };
  try {
    const config = await storage.loadConfig(familyId);
    await deliverPending({
      storage: watching,
      familyId,
      messenger: deps.messenger,
      entries: "all",
      chatIds: config.recipients.map((recipient) => recipient.telegram_chat_id),
      log: (message) => runtime.log("info", message),
    });
  } catch (error) {
    failures.push(`deliver: ${messageOf(error)}`);
  }
  try {
    await recordSent(storage, familyId, delivered, runtime.now(), deps.journalPrimary);
  } catch (error) {
    failures.push(`journal: ${messageOf(error)}`);
  }
}

/**
 * Runs one scheduled pass: the Payment engine, then the delivery of the Outbox to the Recipients.
 * With reminders off it stores the Payments and makes no Telegram call; see `RunDeps.remindersEnabled`.
 * Returns the failure texts. The caller rejects when the list is not empty. A failure on the Kody fetch
 * limit is logged but not returned, so the job does not fail on the weekly cap.
 */
export async function runPaymentsWatch(deps: RunDeps): Promise<string[]> {
  const failures: string[] = [];
  await runEngine(deps, failures);
  await editCancelled(deps, failures);
  if (deps.remindersEnabled) await deliverAll(deps, failures);
  else await retireQueued(deps, failures);
  return reportFailures(deps.runtime, failures);
}
