/**
 * The whole payment flow, offline: invented organizer answers, the real `activities-watch` readers, the scheduled
 * payment pass with reminders off, the `./payment-qr` export, a Dashboard confirmation, a Telegram confirmation through
 * the `librus-watch` router, and a payment that the organizer ledger settles. Run with `PAYMENT_DEMO=1` to write every
 * stage to `/tmp/payment-flow.json`.
 */
import { writeFileSync } from "node:fs";
import { createMemoryStorage, type JournalEvent } from "@automations/librus-data";
import { fakeRuntime, type Config } from "@automations/shared";
import { runActivitiesWatch } from "@tomiwu/activities-watch";
import { handleTelegramWebhook } from "@tomiwu/librus-watch";
import { describe, expect, it } from "vitest";
import { handleDashboard, tokenDigest, type DashboardDeps } from "./dashboard.ts";
import { createConfigFeeSource } from "./fee-source.ts";
import { prepareLedgerPass } from "./ledger-pass.ts";
import { LEDGER_SERVICES } from "./ledger-view.ts";
import { paymentQrExport } from "./payment-qr-export.ts";
import { runPaymentsWatch } from "./run.ts";
import { handleTelegramUpdate } from "./telegram-update.ts";
import { FLOW_SERVICES, SECRETS, type Answers, type Stage } from "./test-fixtures/payment-flow.ts";
import { CHILD1, FAMILY_ID } from "./test-fixtures/ledger.ts";

const T0 = new Date("2026-12-10T08:00:00Z");
const HOURS = 3_600_000;
const TOKEN = "example-token-one";

const config = (): Config => ({
  family: { id: FAMILY_ID, name: "Example Family", timezone: "UTC", default_language: "en" },
  children: [{ id: CHILD1, family_id: FAMILY_ID, name: "Child One", has_librus: true, calendar_id: null }],
  accounts: LEDGER_SERVICES.map((service) => FLOW_SERVICES[service]!.account),
  activities: LEDGER_SERVICES.map((service) => FLOW_SERVICES[service]!.activity),
  recipients: [{ id: "r1", family_id: FAMILY_ID, telegram_chat_id: "1000001", language: "en", child_ids: [CHILD1] }],
});

/** The world of one test: in-memory storage and a fake organizer network that counts every request. */
function world() {
  const requests: string[] = [];
  const telegram: string[] = [];
  let stage: Stage = "open";
  const runtime = fakeRuntime({
    now: T0,
    secrets: SECRETS,
    respond: (input, init) => {
      const url = new URL(input);
      const key = `${init?.method ?? "GET"} ${url.origin}${url.pathname}`;
      requests.push(key);
      const answers: Answers = Object.assign({}, ...LEDGER_SERVICES.map((service) => FLOW_SERVICES[service]!.answers(stage)));
      const answer = answers[key] ?? { status: 404, body: "missing" };
      return new Response(answer.body, { status: answer.status ?? 200, headers: answer.location ? { location: answer.location } : {} });
    },
  });
  const storage = createMemoryStorage({ configs: [config()], now: () => runtime.now() });
  const messenger = { send: async (chat: string) => void telegram.push(`send|${chat}`) };
  const client = { call: async (method: string) => void telegram.push(method) };
  return { requests, telegram, runtime, storage, messenger, client, setStage: (next: Stage) => void (stage = next) };
}
type World = ReturnType<typeof world>;

/** Moves the clock and reads all organizers with the readers of `activities-watch`. */
async function acquire(w: World, stage: Stage, at: Date): Promise<string[]> {
  w.setStage(stage);
  w.runtime.setNow(at);
  return runActivitiesWatch({ runtime: w.runtime, storage: w.storage, messenger: w.messenger, familyId: FAMILY_ID });
}

/** The scheduled payment pass of `payments-watch`, with reminders off. */
async function payPass(w: World): Promise<string[]> {
  const ledger = await prepareLedgerPass({ runtime: w.runtime, storage: w.storage, familyId: FAMILY_ID, remindersEnabled: false, journalPrimary: true, fallback: createConfigFeeSource() });
  return runPaymentsWatch({
    runtime: w.runtime, storage: w.storage, messenger: w.messenger, familyId: FAMILY_ID, source: ledger.source,
    derivedFees: ledger.derivedFees, journalPrimary: true, remindersEnabled: false,
  });
}

const heads = (w: World): Promise<JournalEvent[]> => w.storage.listHeads(FAMILY_ID, { kinds: ["payment"] });
const events = (w: World): Promise<JournalEvent[]> => w.storage.listEvents(FAMILY_ID, { kinds: ["payment"] });
const exported = (w: World) => paymentQrExport({ runtime: w.runtime, storage: w.storage, familyId: FAMILY_ID });

const request = (path: string, init: RequestInit = {}) => new Request(`https://example.test${path}`, init);
const form = (path: string, body: string) => request(path, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } });

/** Signs in to the Dashboard and presses Paid on the unpaid row of the given amount. */
async function dashboardPaid(w: World, amount: number): Promise<void> {
  const deps: DashboardDeps = {
    storage: w.storage, familyId: FAMILY_ID, now: () => w.runtime.now(), readJournal: true, journalPrimary: true,
    allowlist: [{ user: "adult-one", tokenDigest: await tokenDigest(TOKEN) }],
  };
  const cookie = ((await handleDashboard(form("/login", `user=adult-one&token=${TOKEN}`), deps, "")).headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const page = await (await handleDashboard(request("/", { headers: { cookie } }), deps, "")).text();
  const unpaid = page.split("<h2>").find((part) => part.startsWith("Unpaid")) ?? "";
  const row = unpaid.split("<tr>").find((part) => part.includes(`>${(amount / 100).toFixed(2)}<`)) ?? "";
  const path = /action="(\/payments\/[^"]+\/paid)"/.exec(row)?.[1] ?? "";
  expect(path).not.toBe("");
  expect((await handleDashboard(request(path, { method: "POST", headers: { cookie } }), deps, "")).status).toBe(303);
}

/** Presses the Paid button of a payment message. The update goes through the `librus-watch` router to `payments-watch`. */
async function telegramPaid(w: World, paymentId: string): Promise<void> {
  const callback = { familyId: FAMILY_ID, storage: w.storage, client: w.client, journalPrimary: true };
  const forwardPayment = (update: unknown) => handleTelegramUpdate({ callback, log: () => undefined }, update);
  const update = { update_id: 1, callback_query: { id: "cb1", data: `pay:${paymentId}:paid`, message: { message_id: 7, caption: "Example caption", chat: { id: 1000001 } } } };
  await handleTelegramWebhook({ forwardPayment, log: () => undefined }, { webhook: { name: "telegram" }, request: { json: update } });
}

/** Runs the action and checks that it sent no request to an organizer. */
async function withoutOrganizerRequests<T>(w: World, action: () => Promise<T>): Promise<T> {
  const before = w.requests.length;
  const result = await action();
  expect(w.requests).toHaveLength(before);
  return result;
}

const stored = async (w: World) =>
  (await heads(w)).map((head) => ({ organizer: head.payload.organizer, amount: head.payload.amount, status: head.payload.status, confirmationSource: head.payload.confirmationSource ?? null, paidOn: head.payload.paidOn ?? null }))
    .sort((a, b) => String(a.organizer).localeCompare(String(b.organizer)));

const qrView = (out: Awaited<ReturnType<typeof exported>>) =>
  out.payments.map(({ organizer, amount, method, qrPayload, qrUnavailableReason }) => ({ organizer, amount, method, qrPayload, qrUnavailableReason })).sort((a, b) => a.organizer.localeCompare(b.organizer));

const outboxCount = async (w: World): Promise<number> => (await w.storage.pendingNotifications(FAMILY_ID)).length + (await w.storage.sentMessages(FAMILY_ID)).length;

const EXPECTED = LEDGER_SERVICES.flatMap((service) => FLOW_SERVICES[service]!.payments.map((payment) => ({ ...payment, service })));

describe("the services of the flow", () => {
  it("has one end-to-end fixture for each ledger Service, and no other", () => {
    expect(Object.keys(FLOW_SERVICES).sort()).toEqual([...LEDGER_SERVICES].sort());
  });
});

describe("the payment flow", () => {
  it("runs from organizer data to paid confirmation", async () => {
    const w = world();
    const demo: Record<string, unknown> = {};

    // 1. Acquisition and storage: the readers of activities-watch save the ledgers; the pass stores the payments.
    expect(await acquire(w, "open", T0)).toEqual([]);
    const afterFirstRead = w.requests.length;
    expect(afterFirstRead).toBeGreaterThan(0);
    const ledgers = await w.storage.listHeads(FAMILY_ID, { kinds: ["ledger"] });
    expect(ledgers.map((ledger) => ledger.payload.service).sort()).toEqual([...LEDGER_SERVICES].sort());
    demo.acquiredLedgers = ledgers.map(({ payload }) => ({ service: payload.service, entries: payload.entries, balance: payload.balance ?? null, transfer: payload.transfer ?? null }));

    const sentBefore = w.telegram.length;
    expect(await withoutOrganizerRequests(w, () => payPass(w))).toEqual([]);
    const open = await stored(w);
    expect(open.map(({ organizer, amount, status }) => ({ organizer, amount, status })).sort((a, b) => String(a.organizer).localeCompare(String(b.organizer)))).toEqual(
      EXPECTED.map(({ organizer, amount }) => ({ organizer, amount, status: "pending" })).sort((a, b) => a.organizer.localeCompare(b.organizer)),
    );
    expect(w.telegram).toHaveLength(sentBefore);
    expect(await outboxCount(w)).toBe(0);
    demo.storedPayments = open;

    // 2. The QR export: only the bank-transfer payments with transfer data have a QR.
    const firstExport = await withoutOrganizerRequests(w, () => exported(w));
    const firstView = qrView(firstExport);
    expect(firstView.filter((item) => item.qrPayload !== null).map((item) => item.organizer)).toEqual(["Example Foundation - Piano", "Example Foundation - Violin"]);
    expect(firstView.find((item) => item.organizer === "Dance")).toMatchObject({ method: "online", qrUnavailableReason: "online_only" });
    expect(firstView.find((item) => item.organizer === "Choir")).toMatchObject({ method: "unknown", qrUnavailableReason: "missing_transfer_data" });
    demo.qrOutput = firstView;

    // 3. Confirmation: Dashboard (Dance), Telegram router (Choir), organizer ledger (Piano).
    await withoutOrganizerRequests(w, () => dashboardPaid(w, 15000));
    const choir = firstExport.payments.find((item) => item.organizer === "Choir")!;
    await withoutOrganizerRequests(w, () => telegramPaid(w, choir.paymentId));
    expect(await acquire(w, "settled", new Date(T0.getTime() + 21 * HOURS))).toEqual([]);
    expect(w.requests.length).toBeGreaterThan(afterFirstRead);
    expect(await withoutOrganizerRequests(w, () => payPass(w))).toEqual([]);
    const closed = await stored(w);
    expect(closed).toEqual([
      { organizer: "Choir", amount: 4000, status: "paid", confirmationSource: "parent_telegram", paidOn: null },
      { organizer: "Dance", amount: 15000, status: "paid", confirmationSource: "parent_dashboard", paidOn: null },
      { organizer: "Example Foundation - Piano", amount: 8000, status: "paid", confirmationSource: "organizer_ledger", paidOn: "2026-12-11" },
      { organizer: "Example Foundation - Violin", amount: 6000, status: "pending", confirmationSource: null, paidOn: null },
    ]);
    demo.confirmation = closed;

    // 4. The next pass keeps the payments closed, makes no duplicate and no message; the export drops them.
    const eventCount = (await events(w)).length;
    expect(await withoutOrganizerRequests(w, () => payPass(w))).toEqual([]);
    expect(await events(w)).toHaveLength(eventCount);
    expect(new Set((await heads(w)).map((head) => head.stream)).size).toBe(4);
    expect(await stored(w)).toEqual(closed);
    const finalView = qrView(await withoutOrganizerRequests(w, () => exported(w)));
    expect(finalView.map((item) => item.organizer)).toEqual(["Example Foundation - Violin"]);
    expect(finalView[0]?.qrPayload).toContain("|006000|");
    demo.finalQrOutput = finalView;

    // 5. A failed organizer read keeps the stored payments and removes the QR of the account.
    const failures = await acquire(w, "failed", new Date(T0.getTime() + 42 * HOURS));
    expect(failures).toHaveLength(1);
    expect(failures[0]).toContain("edusky");
    const afterFailedRead = w.telegram.length;
    expect(await withoutOrganizerRequests(w, () => payPass(w))).toEqual([]);
    expect(await stored(w)).toEqual(closed);
    expect(await events(w)).toHaveLength(eventCount);
    const failedView = qrView(await withoutOrganizerRequests(w, () => exported(w)));
    expect(failedView).toEqual([expect.objectContaining({ organizer: "Example Foundation - Violin", qrPayload: null, qrUnavailableReason: "stale_ledger" })]);
    expect(w.telegram).toHaveLength(afterFailedRead);
    demo.failedReadQrOutput = failedView;

    if (process.env.PAYMENT_DEMO === "1") writeFileSync("/tmp/payment-flow.json", `${JSON.stringify(demo, null, 2)}\n`);
  });
});
