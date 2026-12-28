/**
 * Dashboard Paid and Skip for Payments that come from the saved ledgers (no Fee rows, reminders off). All data is
 * invented. Run with `PAYMENT_DEMO=1` to write the Dashboard HTML before and after the clicks to
 * `/tmp/dashboard-derived-before.html` and `/tmp/dashboard-derived-after.html`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import type { JournalEvent } from "@automations/librus-data";
import { fakeRuntime, type Account } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { DECISION_ACTIONS, handleDashboard, tokenDigest, type DashboardDeps } from "./dashboard.ts";
import { fallbackFeeFromHead, listEffectiveFees } from "./effective-fees.ts";
import { createConfigFeeSource } from "./fee-source.ts";
import { prepareLedgerPass } from "./ledger-pass.ts";
import { LEDGER_SERVICES } from "./ledger-view.ts";
import { runPaymentsWatch } from "./run.ts";
import { account, FAMILY_ID, memoryWith, NOW, seedLedger } from "./test-fixtures/ledger.ts";
import { UNPAID_LEDGER_FIXTURES } from "./test-fixtures/dashboard-derived.ts";

const TOKEN = "example-token-one";
const STALE = new Date(NOW.getTime() + 30 * 3_600_000);
const DECISIONS = Object.entries(DECISION_ACTIONS);
const ACTIVENOW = UNPAID_LEDGER_FIXTURES.activenow!.amount;
type Storage = ReturnType<typeof memoryWith>;

async function setup(services: readonly string[]): Promise<{ storage: Storage; deps: DashboardDeps }> {
  const fixtures = services.map((service) => UNPAID_LEDGER_FIXTURES[service]!);
  const storage = memoryWith(fixtures.map((fixture) => account(fixture.accountId, fixture.snapshot.service as Account["service"])));
  for (const fixture of fixtures) await seedLedger(storage, { accountId: fixture.accountId, snapshot: fixture.snapshot });
  const deps: DashboardDeps = {
    storage,
    familyId: FAMILY_ID,
    now: () => NOW,
    readJournal: true,
    journalPrimary: true,
    allowlist: [{ user: "adult-one", tokenDigest: await tokenDigest(TOKEN) }],
  };
  return { storage, deps };
}

/** The scheduled payment pass with `remindersEnabled` off and no Fee rows. A Telegram send is a failure. */
async function pass(storage: Storage, now: Date = NOW): Promise<void> {
  const runtime = fakeRuntime({ now });
  const ledger = await prepareLedgerPass({ runtime, storage, familyId: FAMILY_ID, remindersEnabled: false, journalPrimary: true, fallback: createConfigFeeSource() });
  const messenger = { send: async () => Promise.reject(new Error("send with reminders off")) };
  const failures = await runPaymentsWatch({
    runtime, storage, messenger, familyId: FAMILY_ID, source: ledger.source, derivedFees: ledger.derivedFees, journalPrimary: true, remindersEnabled: false,
  });
  expect(failures).toEqual([]);
}

const events = (storage: Storage): Promise<JournalEvent[]> => storage.listEvents(FAMILY_ID, { kinds: ["payment"] });
const heads = (storage: Storage): Promise<JournalEvent[]> => storage.listHeads(FAMILY_ID, { kinds: ["payment"] });
const headOfAmount = async (storage: Storage, amount: number): Promise<JournalEvent> => (await heads(storage)).find((head) => head.payload.amount === amount)!;

const request = (path: string, init: RequestInit = {}) => new Request(`https://example.test${path}`, init);
const form = (path: string, body: string) =>
  request(path, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } });
const press = (path: string, cookie: string) => request(path, { method: "POST", headers: cookie ? { cookie } : {} });

async function signIn(deps: DashboardDeps, user = "adult-one", token = TOKEN): Promise<string> {
  const response = await handleDashboard(form("/login", `user=${user}&token=${token}`), deps, "");
  return (response.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
}

async function page(deps: DashboardDeps, cookie: string): Promise<string> {
  return (await handleDashboard(request("/", { headers: { cookie } }), deps, "")).text();
}

const sectionOf = (body: string, title: string): string => body.split("<h2>").find((part) => part.startsWith(title)) ?? "";
const money = (amount: number): string => (amount / 100).toFixed(2);

/** The form action that the Dashboard shows in the unpaid table for the Payment of the given amount. */
function paymentPath(body: string, amount: number, action: string): string {
  const row = sectionOf(body, "Unpaid").split("<tr>").find((part) => part.includes(`>${money(amount)}<`)) ?? "";
  return new RegExp(`action="(/payments/[^"]+/${action})"`).exec(row)?.[1] ?? "";
}

const notifications = async (storage: Storage): Promise<number> => (await storage.pendingNotifications(FAMILY_ID)).length + (await storage.sentMessages(FAMILY_ID)).length;

/** Signs in at `deps.now()`, presses the action for the Payment of the given amount, and checks the Journal and the next pass. */
async function decideAndPassAgain(storage: Storage, deps: DashboardDeps, amount: number, action: string, status: string): Promise<void> {
  const cookie = await signIn(deps);
  const path = paymentPath(await page(deps, cookie), amount, action);
  expect(path).not.toBe("");
  expect((await handleDashboard(press(path, cookie), deps, "")).status).toBe(303);
  const at = deps.now();
  const head = await headOfAmount(storage, amount);
  expect(head.payload).toMatchObject({ status, confirmationSource: "parent_dashboard", decidedBy: "adult-one", decidedAt: at.toISOString(), paidOn: null });
  const count = (await events(storage)).length;
  await pass(storage, at);
  expect(await events(storage)).toHaveLength(count);
  expect(await notifications(storage)).toBe(0);
}

describe("every ledger Service has an unpaid fixture", () => {
  it("lists exactly the ledger Services", () => {
    expect(Object.keys(UNPAID_LEDGER_FIXTURES).sort()).toEqual([...LEDGER_SERVICES].sort());
  });
});

describe.each(LEDGER_SERVICES.map((service) => [service]))("%s payment with no Fee row", (service) => {
  it.each(DECISIONS)("is stored as pending, then %s by the Dashboard, and the next pass leaves it", async (action, status) => {
    const { storage, deps } = await setup([service]);
    await pass(storage);
    expect(await storage.listFees(FAMILY_ID)).toEqual([]);
    expect((await heads(storage)).map((head) => head.payload.status)).toEqual(["pending"]);
    await decideAndPassAgain(storage, deps, UNPAID_LEDGER_FIXTURES[service]!.amount, action, status);
  });
});

describe("a payment whose ledger became stale", () => {
  it.each(DECISIONS)("can be %s with the fallback Fee", async (action, status) => {
    const { storage, deps } = await setup(["activenow"]);
    await pass(storage);
    const fallback = fallbackFeeFromHead(await headOfAmount(storage, ACTIVENOW));
    expect(await listEffectiveFees(storage, FAMILY_ID, { journalPrimary: true, now: NOW })).not.toEqual([fallback]);
    expect(await listEffectiveFees(storage, FAMILY_ID, { journalPrimary: true, now: STALE })).toEqual([fallback]);
    await decideAndPassAgain(storage, { ...deps, now: () => STALE }, ACTIVENOW, action, status);
  });
});

describe("the Dashboard with all Services", () => {
  it("moves the paid Payment to the paid table and the skipped Payment out of the unpaid table", async () => {
    const { storage, deps } = await setup([...LEDGER_SERVICES]);
    await pass(storage);
    const cookie = await signIn(deps);
    const before = await page(deps, cookie);
    const [paid, skipped, kept] = ["activenow", "edusky", "mondo"].map((service) => money(UNPAID_LEDGER_FIXTURES[service]!.amount));
    await handleDashboard(press(paymentPath(before, ACTIVENOW, "paid"), cookie), deps, "");
    await handleDashboard(press(paymentPath(before, UNPAID_LEDGER_FIXTURES.edusky!.amount, "skip"), cookie), deps, "");
    const after = await page(deps, cookie);
    expect(sectionOf(before, "Unpaid")).toContain(paid);
    expect(sectionOf(after, "Unpaid")).not.toContain(paid);
    expect(sectionOf(after, "Unpaid")).not.toContain(skipped);
    expect(sectionOf(after, "Unpaid")).toContain(kept);
    expect(sectionOf(after, "Paid")).toContain(paid);
    expect(sectionOf(after, "Paid")).not.toContain(skipped);
    if (process.env.PAYMENT_DEMO === "1") {
      writeFileSync("/tmp/dashboard-derived-before.html", before);
      writeFileSync("/tmp/dashboard-derived-after.html", after);
    }
  });
});

describe("a press that must change nothing", () => {
  async function pending() {
    const { storage, deps } = await setup(["activenow"]);
    await pass(storage);
    const cookie = await signIn(deps);
    return { storage, deps, cookie, path: paymentPath(await page(deps, cookie), ACTIVENOW, "paid") };
  }

  it("does not change a decided Payment on a repeated press", async () => {
    const { storage, deps, cookie, path } = await pending();
    await handleDashboard(press(path, cookie), deps, "");
    const decided = await events(storage);
    await handleDashboard(press(path.replace("/paid", "/skip"), cookie), deps, "");
    await handleDashboard(press(path, cookie), deps, "");
    expect(await events(storage)).toEqual(decided);
  });

  it("does not change anything without a session", async () => {
    const { storage, deps, path } = await pending();
    const before = await events(storage);
    const response = await handleDashboard(press(path, ""), deps, "");
    expect(await response.text()).toContain('action="/login"');
    expect(await events(storage)).toEqual(before);
  });

  it("does not change anything for a user who is not on the allowlist", async () => {
    const { storage, deps, path } = await pending();
    const before = await events(storage);
    expect(await signIn(deps, "adult-two", TOKEN)).toBe("");
    const forged = `payments_dashboard=adult-two.${await tokenDigest(await tokenDigest(TOKEN))}`;
    await handleDashboard(press(path, forged), deps, "");
    expect(await events(storage)).toEqual(before);
  });

  it("does not change anything after the user leaves the allowlist", async () => {
    const { storage, deps, cookie, path } = await pending();
    const before = await events(storage);
    await handleDashboard(press(path, cookie), { ...deps, allowlist: [] }, "");
    expect(await events(storage)).toEqual(before);
  });
});

describe("every POST route of the Dashboard", () => {
  const source = readFileSync(new URL("./dashboard.ts", import.meta.url), "utf8");
  const sourceRoutes = [...source.matchAll(/"POST (\/[^"]*)"/g)].map((match) => match[1]);

  it("is listed in this test, so a new route fails until it is checked", () => {
    expect(sourceRoutes.sort()).toEqual(["/login", "/logout", "/payments/"]);
  });

  const paths = ["/login", "/logout", ...Object.keys(DECISION_ACTIONS).map((action) => `/payments/p1/${action}`)];

  it.each(paths.map((path) => [path]))("%s gives no session and no change to a request without a session", async (path) => {
    const { storage, deps } = await setup(["activenow"]);
    await pass(storage);
    const before = await events(storage);
    const response = await handleDashboard(form(path, "user=adult-one&token=wrong"), deps, "");
    expect((response.headers.get("set-cookie") ?? "").split(";")[0]).toMatch(/^(payments_dashboard=)?$/);
    expect(await response.text()).not.toContain("Child One");
    expect(await events(storage)).toEqual(before);
  });

  it("presses every confirmation action on a real Payment without a session and changes nothing", async () => {
    const { storage, deps } = await setup(["activenow"]);
    await pass(storage);
    const body = await page(deps, await signIn(deps));
    const before = await events(storage);
    for (const action of Object.keys(DECISION_ACTIONS)) {
      const path = paymentPath(body, ACTIVENOW, action);
      expect(path).not.toBe("");
      await handleDashboard(press(path, ""), deps, "");
    }
    expect(await events(storage)).toEqual(before);
  });
});
