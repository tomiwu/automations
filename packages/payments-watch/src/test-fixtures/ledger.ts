import {
  createMemoryStorage,
  ledgerCheckStream,
  ledgerStream,
  type Fee,
  type LedgerCheck,
  type LedgerEntry,
  type LedgerSnapshot,
  type MemoryStorage,
} from "@automations/librus-data";
import type { Account, Config } from "@automations/shared";

/** Invented data for the tests of the saved-ledger flow. */
export const FAMILY_ID = "00000000-0000-4000-8000-000000000001";
export const CHILD1 = "00000000-0000-4000-8000-0000000000c1";
export const NOW = new Date("2026-12-10T08:00:00Z");
export const NRB = "61109010140000071219812874";
export const NIP = "5260250274";

export const ACCOUNT_ACTIVENOW = "00000000-0000-4000-8000-0000000000a1";
export const ACCOUNT_MONDO = "00000000-0000-4000-8000-0000000000a2";
export const ACCOUNT_EDUSKY = "00000000-0000-4000-8000-0000000000a3";

export const account = (id: string, service: Account["service"]): Account => ({
  id,
  family_id: FAMILY_ID,
  child_id: CHILD1,
  service,
  origin: "https://organizer.example.org",
  group: null,
  login_secret: "CHILD1_ORGANIZER_LOGIN",
  password_secret: "CHILD1_ORGANIZER_PASSWORD",
  enabled: true,
});

export const config = (accounts: Account[]): Config => ({
  family: { id: FAMILY_ID, name: "Example Family", timezone: "UTC", default_language: "en" },
  children: [{ id: CHILD1, family_id: FAMILY_ID, name: "Child One", has_librus: true, calendar_id: null }],
  accounts,
  activities: [],
  recipients: [{ id: "r1", family_id: FAMILY_ID, telegram_chat_id: "1000001", language: "en", child_ids: [CHILD1] }],
});

export const entry = (date: string, title: string, amount: number, kind: LedgerEntry["kind"] = "charge"): LedgerEntry => ({
  key: `${date}:${kind}:${amount}:${title}`,
  date,
  title,
  amount,
  kind,
});

export const snapshot = (accountId: string, overrides: Partial<LedgerSnapshot> = {}): LedgerSnapshot => ({
  service: "activenow",
  accountId,
  banner: null,
  entries: [],
  ...overrides,
});

export const hoursBefore = (hours: number, now: Date = NOW): string => new Date(now.getTime() - hours * 3_600_000).toISOString();

export interface SeedLedger {
  accountId: string;
  snapshot?: LedgerSnapshot;
  readAt?: string;
  /** Default `ok`. With another outcome, only the check head is written. */
  outcome?: LedgerCheck["outcome"];
  /** True: write no check head (the Account was never read). */
  noCheck?: boolean;
  /** More fields of the check head, for example a pause. Not typed, so a test can write an invalid one. */
  checkExtra?: Record<string, unknown>;
}

/** Writes the Journal events of one read: the snapshot (when given) and the check head. */
export async function seedLedger(storage: MemoryStorage, seed: SeedLedger): Promise<void> {
  const outcome = seed.outcome ?? "ok";
  const check: LedgerCheck = { readAt: seed.readAt ?? hoursBefore(1), outcome, entries: seed.snapshot?.entries.length ?? 0 };
  const base = { familyId: FAMILY_ID, childId: CHILD1, seq: 1, day: null, contentHash: "h", source: "activities-watch" };
  const events = [
    ...(seed.snapshot ? [{ ...base, stream: ledgerStream(seed.accountId), kind: "ledger" as const, eventType: "LedgerObserved", payload: { ...seed.snapshot } }] : []),
    ...(seed.noCheck ? [] : [{ ...base, stream: ledgerCheckStream(seed.accountId), kind: "check" as const, eventType: "LedgerChecked", payload: { ...check, ...seed.checkExtra } }]),
  ];
  await storage.appendEvents(events);
}

export function memoryWith(accounts: Account[], fees: Fee[] = []): MemoryStorage {
  const storage = createMemoryStorage({ configs: [config(accounts)], now: () => NOW });
  for (const fee of fees) storage.setFee(fee);
  return storage;
}

export const realFee = (overrides: Partial<Fee> = {}): Fee => ({
  id: "00000000-0000-4000-8000-0000000000f1",
  familyId: FAMILY_ID,
  childId: CHILD1,
  organizer: "Example Organizer",
  recipientName: "Example Recipient",
  nip: null,
  account: NRB,
  title: "Example fee",
  dueDay: 20,
  notifyDay: 10,
  reminderDay: 14,
  amounts: {},
  sourceUrl: null,
  accountId: null,
  enabled: true,
  ...overrides,
});
