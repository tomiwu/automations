/**
 * The one place where payments-watch writes the Outbox. A producer gives a registered payment notification type and the
 * parts of the key; the key shape comes from `@automations/librus-data`. When `remindersEnabled` is not true, nothing is
 * queued, except the `cancel-edit` marker: it is born delivered and never sent.
 */
import { pendingFor, paymentNoticeKey, type NewNotification, type PaymentNoticeType, type StorageAdapter } from "@automations/librus-data";

const MARKERS: readonly PaymentNoticeType[] = ["cancel-edit"];

export interface PaymentOutbox {
  /** True when payment notifications may be queued (deployment config `remindersEnabled`). */
  readonly enabled: boolean;
  /** Queues one entry. Returns true when it is new. Returns false, and writes nothing, when reminders are off. */
  enqueue(type: PaymentNoticeType, parts: readonly string[], entry: Omit<NewNotification, "key">): Promise<boolean>;
}

export function createPaymentOutbox(storage: StorageAdapter, remindersEnabled = false): PaymentOutbox {
  return {
    enabled: remindersEnabled,
    async enqueue(type, parts, entry) {
      if (!remindersEnabled && !MARKERS.includes(type)) return false;
      return storage.enqueueNotification({ ...entry, key: paymentNoticeKey(type, parts) });
    },
  };
}

/** Marks the queued payment entries as retired: delivered, but never sent. It records no sent time. Returns the count. */
export async function retirePaymentEntries(storage: StorageAdapter, familyId: string): Promise<number> {
  const keys = (await pendingFor(storage, familyId, "payments-watch")).map((entry) => entry.key);
  await storage.markDeliveredMany(keys);
  return keys.length;
}
