import { planPaymentOrganizer, type Fee, type JournalEvent, type NewJournalEvent } from "@automations/librus-data";

/** The part of a pass that the rename step changes. */
export interface RenameContext {
  /** The heads of the `payment:` streams. A renamed head replaces the old one, so a later event of the pass follows it. */
  heads: Map<string, JournalEvent>;
  /** The Journal events of the pass. */
  events: NewJournalEvent[];
  now: Date;
}

/**
 * Gives each stored Payment of a derived Fee the display name in `organizer`, once. A `PaymentChanged` event keeps the
 * status, the amount and the decision data, also for a `paid` Payment. A head with the name already gets nothing, so a
 * repeated run appends nothing. A Payment of a Fee that this pass does not derive is not changed.
 */
export async function renameStoredPayments(context: RenameContext, derived: readonly Fee[]): Promise<void> {
  const names = new Map(derived.map((fee) => [fee.id, fee.organizer]));
  await changeHeads(context, async (head) => {
    const name = names.get(String(head.payload.feeId));
    return name === undefined ? null : planPaymentOrganizer(head, name);
  });
}

/** Adds the event that `plan` gives for each head to the pass. The event replaces the head, so a later event of the pass follows it. */
export async function changeHeads(context: RenameContext, plan: (head: JournalEvent) => Promise<NewJournalEvent | null>): Promise<void> {
  for (const head of [...context.heads.values()]) {
    const event = await plan(head);
    if (!event) continue;
    context.events.push(event);
    context.heads.set(head.stream, { ...event, recordedAt: context.now });
  }
}
