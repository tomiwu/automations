import { contentHash, ledgerCheckStream, ledgerStream, planEvents } from "@automations/librus-data";
import type { Classifier, JournalEvent, LedgerCheck, LedgerCheckOutcome, LedgerFailureCount, LedgerPause, LedgerSnapshot, NewJournalEvent, Observed, StorageAdapter } from "@automations/librus-data";
import type { Account } from "@automations/shared";

const SOURCE = "activities-watch";
const ERROR_MAX = 200;

const LEDGER_TYPES: Classifier<LedgerSnapshot> = {
  added: () => "LedgerObserved",
  changed: () => "LedgerChanged",
  vanished: "LedgerVanished",
};

export interface AppendLedgerInput {
  account: Account;
  snapshot: LedgerSnapshot;
  now: Date;
  /** The head of the check stream when the caller read it already. `null` means there is none. Saves one read. */
  checkHead?: JournalEvent | null;
}

export interface AppendLedgerFailureInput {
  account: Account;
  outcome: Exclude<LedgerCheckOutcome, "ok">;
  /** A short reason. It must hold no secret and no page value. */
  error: string;
  /** The failure count and the pause after this failure. */
  state?: { failure?: LedgerFailureCount; pause?: LedgerPause };
  now: Date;
  /** The head of the check stream when the caller read it already. `null` means there is none. Saves one read. */
  checkHead?: JournalEvent | null;
}

/** A short reason without secret placeholders and line breaks. */
export function sanitizeLedgerError(error: string): string {
  const text = error.replace(/\{\{\s*secret[^}]*\}\}/gi, "[secret]").replace(/\s+/g, " ").trim();
  return text.length > ERROR_MAX ? `${text.slice(0, ERROR_MAX - 1)}…` : text;
}

async function checkedEvent(
  familyId: string,
  account: Account,
  head: JournalEvent | undefined,
  payload: LedgerCheck,
): Promise<NewJournalEvent> {
  return {
    familyId,
    childId: account.child_id,
    stream: ledgerCheckStream(account.id),
    seq: (head?.seq ?? 0) + 1,
    kind: "check",
    day: null,
    eventType: "LedgerChecked",
    payload: { ...payload },
    contentHash: await contentHash(payload),
    source: SOURCE,
  };
}

/** The head of the check stream: the given one, or one read from storage. */
async function headOf(storage: StorageAdapter, familyId: string, account: Account, given?: JournalEvent | null): Promise<JournalEvent | undefined> {
  if (given !== undefined) return given ?? undefined;
  const [head] = await storage.listHeads(familyId, { streams: [ledgerCheckStream(account.id)] });
  return head;
}

/**
 * Saves one ledger snapshot of an Account in the Journal, for any organizer. The first snapshot gives
 * `LedgerObserved`. A different content hash gives `LedgerChanged`. The same content gives no snapshot
 * event. Each call also appends one `LedgerChecked` event with `outcome: "ok"`. Both go in one call.
 * Returns the number of appended events.
 */
export async function appendLedger(storage: StorageAdapter, familyId: string, input: AppendLedgerInput): Promise<number> {
  const { account, snapshot, now } = input;
  const stream = ledgerStream(account.id);
  const [head] = await storage.listHeads(familyId, { streams: [stream] });
  const observed: Observed<LedgerSnapshot> = { stream, childId: account.child_id, kind: "ledger", day: null, state: snapshot };
  const changes = await planEvents({
    familyId,
    source: SOURCE,
    heads: head ? [head] : [],
    observed: [observed],
    inVanishScope: () => false,
    classify: LEDGER_TYPES,
  });
  const payload: LedgerCheck = { readAt: now.toISOString(), outcome: "ok", entries: snapshot.entries.length };
  const check = await checkedEvent(familyId, account, await headOf(storage, familyId, account, input.checkHead), payload);
  return storage.appendEvents([...changes, check]);
}

/**
 * Records a failed read of the ledger of an Account. It appends only one `LedgerChecked` event. It never
 * appends a snapshot, so a failure never replaces an earlier snapshot and never looks like "nothing to pay".
 */
export async function appendLedgerFailure(storage: StorageAdapter, familyId: string, input: AppendLedgerFailureInput): Promise<number> {
  const { account, outcome, error, now, state } = input;
  const payload: LedgerCheck = {
    readAt: now.toISOString(),
    outcome,
    entries: 0,
    error: sanitizeLedgerError(error),
    ...(state?.failure ? { failure: state.failure } : {}),
    ...(state?.pause ? { pause: state.pause } : {}),
  };
  const head = await headOf(storage, familyId, account, input.checkHead);
  return storage.appendEvents([await checkedEvent(familyId, account, head, payload)]);
}
