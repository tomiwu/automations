import { paymentsFromJournalHeads, type Fee, type Payment, type StorageAdapter } from "@automations/librus-data";

/** Loads Payments for the Dashboard: the projection table, or the Journal heads with table ids when set. */
export async function loadDashboardPayments(
  storage: StorageAdapter,
  familyId: string,
  fees: readonly Fee[],
  readJournal: boolean,
): Promise<Payment[]> {
  const table = await storage.listPayments(familyId);
  if (!readJournal) return table;
  const heads = await storage.listHeads(familyId, { kinds: ["payment"] });
  return paymentsFromJournalHeads(heads, fees, familyId, table);
}