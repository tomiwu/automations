/**
 * The one place where payments-watch writes the Outbox. A producer gives a registered payment notification type and the
 * parts of the key; the key shape comes from `@automations/librus-data`. When `remindersEnabled` is not true, nothing is
 * queued, except the `cancel-edit` marker (it is born delivered and never sent) and, with `debtAlertsEnabled` on, the
 * `debt-alert` entry.
 */
import { isDebtAlertKey } from "./debt-alert.ts";
import { pendingFor, paymentNoticeKey, type NewNotification, type PaymentNoticeType, type StorageAdapter } from "@automations/librus-data";

const MARKERS: readonly PaymentNoticeType[] = ["cancel-edit"];

export interface PaymentOutbox {
  /** True when payment notifications may be queued (deployment config `remindersEnabled`). */
  readonly enabled: boolean;
  /** Queues one entry. Returns true when it is new. Returns false, and writes nothing, when reminders are off. */
  enqueue(type: PaymentNoticeType, parts: readonly string[], entry: Omit<NewNotification, "key">): Promise<boolean>;
}

export function createPaymentOutbox(storage: StorageAdapter, remindersEnabled = false, debtAlertsEnabled = false): PaymentOutbox {
  const allowed = (type: PaymentNoticeType): boolean => remindersEnabled || MARKERS.includes(type) || (debtAlertsEnabled && type === "debt-alert");
  return {
    enabled: remindersEnabled,
    async enqueue(type, parts, entry) {
      if (!allowed(type)) return false;
      return storage.enqueueNotification({ ...entry, key: paymentNoticeKey(type, parts) });
    },
  };
}

/** Which queued payment entries to retire: all, all but the debt alerts, or only the debt alerts. */
export type RetireScope = "all" | "except-debt-alerts" | "debt-alerts";

const inScope = (key: string, scope: RetireScope): boolean => scope === "all" || isDebtAlertKey(key) === (scope === "debt-alerts");

/** Marks the queued payment entries as retired: delivered, but never sent. It records no sent time. Returns the count. */
export async function retirePaymentEntries(storage: StorageAdapter, familyId: string, scope: RetireScope = "all"): Promise<number> {
  const keys = (await pendingFor(storage, familyId, "payments-watch")).map((entry) => entry.key).filter((key) => inScope(key, scope));
  await storage.markDeliveredMany(keys);
  return keys.length;
}
