import { createMemoryStorage } from "@automations/librus-data";
import { countFetches, fakeRuntime, type Config } from "@automations/shared";
import { readScheduledOutcomes } from "../scheduled-outcomes.ts";
import { beforeEach, describe, expect, it, vi } from "vitest";

const FAMILY_ID = "00000000-0000-4000-8000-000000000001";
const CHILD1 = "00000000-0000-4000-8000-0000000000c1";
const config: Config = {
  family: { id: FAMILY_ID, name: "Example Family", timezone: "Europe/Warsaw", default_language: "en" },
  children: [{ id: CHILD1, family_id: FAMILY_ID, name: "Child One", has_librus: true, calendar_id: null }],
  accounts: [],
  activities: [],
  recipients: [{ id: "r1", family_id: FAMILY_ID, telegram_chat_id: "1000001", language: "en", child_ids: [CHILD1] }],
};

const sent: string[] = [];
const storage = createMemoryStorage({ configs: [config] });
storage.setFee({
  id: "00000000-0000-4000-8000-0000000000f1",
  familyId: FAMILY_ID,
  childId: CHILD1,
  organizer: "Example Organizer",
  recipientName: "Example Recipient",
  nip: null,
  account: "61109010140000071219812874",
  title: "Example fee",
  dueDay: 20,
  notifyDay: 10,
  reminderDay: 14,
  amounts: { "2026-01": 15050 },
  sourceUrl: null,
  accountId: null,
  enabled: true,
});

const photoCalls: string[] = [];
let paymentPhotos = false;
let remindersEnabled = true;
let journalPrimary = false;

const ledgerStore = { data: new Map<string, string>(), async get(key: string) { return this.data.get(key); }, async set(key: string, value: string) { this.data.set(key, value); } };

vi.mock("./common.ts", () => ({
  entryDeps: async () => ({
    runtime: fakeRuntime({ now: new Date("2026-01-12T08:00:00Z") }),
    storage,
    familyId: FAMILY_ID,
    counter: countFetches(async () => new Response("")),
    paymentPhotos,
    remindersEnabled,
    journalPrimary,
    counters: ledgerStore,
  }),
  telegramMessenger: { send: async (chatId: string, text: string) => void sent.push(`${chatId}|${text}`) },
  createTelegramClient: () => ({ call: async (method: string, params: { chat_id: string }) => void photoCalls.push(`${method}|${params.chat_id}`) }),
}));

const { default: scheduled } = await import("./scheduled.ts");

describe("scheduled entry", () => {
  beforeEach(() => {
    sent.length = 0;
    photoCalls.length = 0;
    remindersEnabled = true;
  });

  it("rejects input", async () => {
    await expect(scheduled({ a: 1 })).rejects.toThrow("Unknown input key(s): a. Permitted keys: none.");
    await expect(scheduled(null as never)).rejects.toThrow("Input must be an object.");
  });

  it("runs the pass and delivers the Notification as a text with buttons", async () => {
    expect(await scheduled()).toEqual({ ok: true });
    expect(photoCalls).toEqual(["sendMessage|1000001"]);
    expect(sent).toEqual([]);
  });

  it("stores the Payment and makes no Telegram call when reminders are off, even with paymentPhotos", async () => {
    remindersEnabled = false;
    paymentPhotos = true;
    await storage.setFee({ ...(await storage.listFees(FAMILY_ID))[0]!, id: "00000000-0000-4000-8000-0000000000f3" });
    expect(await scheduled()).toEqual({ ok: true });
    expect(photoCalls).toEqual([]);
    expect(sent).toEqual([]);
    paymentPhotos = false;
  });

  it("returns ok false with the ledgers that could not be checked, records the run as failed and does not throw", async () => {
    const config = await storage.loadConfig(FAMILY_ID);
    const account = (id: string, service: string) => ({ id, family_id: FAMILY_ID, child_id: CHILD1, service, enabled: true }) as never;
    config.accounts.push(account("00000000-0000-4000-8000-0000000000a2", "edusky"), account("00000000-0000-4000-8000-0000000000a3", "mondo"));
    journalPrimary = true;
    try {
      expect(await scheduled()).toEqual({
        ok: false,
        partialFailures: [{ part: "ledger", service: "edusky", outcome: "missing" }, { part: "ledger", service: "mondo", outcome: "missing" }],
      });
      expect((await readScheduledOutcomes(ledgerStore)).at(-1)).toMatchObject({ ok: false });
    } finally {
      config.accounts.length = 0;
      journalPrimary = false;
    }
  });

  it("returns ok false and does not throw when a step of the pass failed", async () => {
    const original = storage.listFees.bind(storage);
    vi.spyOn(storage, "listFees").mockImplementationOnce(original).mockRejectedValueOnce(new Error("db down"));
    const result = await scheduled();
    expect(result).toMatchObject({ ok: false, partialFailures: [{ part: expect.any(String), service: "supabase", outcome: "error" }] });
    expect(JSON.stringify(result)).not.toContain("db down");
  });

  it("returns ok true with no partialFailures key when every ledger is fresh and no step failed", async () => {
    expect(await scheduled()).toStrictEqual({ ok: true });
  });

  it("rejects when the pass failed", async () => {
    vi.spyOn(storage, "listFees").mockRejectedValueOnce(new Error("db down"));
    await expect(scheduled({})).rejects.toThrow("payments: db down");
  });

  it("sends QR photos and no Payment text when paymentPhotos is on", async () => {
    paymentPhotos = true;
    const fresh = await storage.listPayments(FAMILY_ID);
    for (const payment of fresh) await storage.setPaymentStatus(payment.id, "skipped", "test");
    storage.setFee({ ...(await storage.listFees(FAMILY_ID))[0]!, id: "00000000-0000-4000-8000-0000000000f2" });
    expect(await scheduled()).toEqual({ ok: true });
    expect(photoCalls).toEqual(["sendPhoto|1000001"]);
    expect(sent).toEqual([]);
    paymentPhotos = false;
  });
});
