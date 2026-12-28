/**
 * Dashboard Paid and Skip for Payments that come from the saved ledgers (no Fee rows, reminders off). All data is
 * invented. Run with `PAYMENT_DEMO=1` to write the Dashboard HTML before and after the clicks to
 * `/tmp/dashboard-derived-before.html` and `/tmp/dashboard-derived-after.html`.
 */
import { readFileSync, writeFileSync } from "node:fs";
import type { JournalEvent } from "@automations/librus-data";
import { fakeRuntime } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { DECISION_ACTIONS, handleDashboard, tokenDigest, type DashboardDeps } from "./dashboard.ts";
import { runPayments } from "./engine.ts";
import { createConfigFeeSource } from "./fee-source.ts";
import { prepareLedgerPass } from "./ledger-pass.ts";
import { LEDGER_SERVICES } from "./ledger-view.ts";
import { ACCOUNT_ACTIVENOW, ACCOUNT_EDUSKY, ACCOUNT_MONDO, account, FAMILY_ID, memoryWith, NOW, seedLedger } from "./test-fixtures/ledger.ts";
import { UNPAID_LEDGER_FIXTURES } from "./test-fixtures/dashboard-derived.ts";

const ACCOUNT_OF: Record<string, string> = { activenow: ACCOUNT_ACTIVENOW, edusky: ACCOUNT_EDUSKY, mondo: ACCOUNT_MONDO };
const TOKEN = "example-token-one";
const STALE = new Date(NOW.getTime() + 30 * 3_600_000);
type Storage = ReturnType<typeof memoryWith>;

async function setup(services: readonly string[]): Promise<{ storage: Storage; deps: DashboardDeps }> {
  const storage = memoryWith(services.map((service) => account(ACCOUNT_OF[service]!, service as "activenow")));
  for (const service of services) {
    const fixture = UNPAID_LEDGER_FIXTURES[service]!;
    await seedLedger(storage, { accountId: fixture.accountId, snapshot: fixture.snapshot });
  }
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

/** The scheduled payment pass with `remindersEnabled` off and no Fee rows. */
async function pass(storage: Storage, now: Date = NOW): Promise<void> {
  const ledger = await prepareLedgerPass({
    runtime: fakeRuntime({ now }),
    storage,
    familyId: FAMILY_ID,
    remindersEnabled: false,
    journalPrimary: true,
    fallback: createConfigFeeSource(),
  });
  await runPayments({ familyId: FAMILY_ID, storage, source: ledger.source, now, journalPrimary: true, derivedFees: ledger.derivedFees });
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

/** The Payment ID that the Dashboard shows in its form action for the Payment of the given amount. */
function paymentPath(body: string, amount: number, action: string): string {
  const row = (sectionOf(body, "Unpaid").split("<tr>").find((part) => part.includes(`>${(amount / 100).toFixed(2)}<`)) ?? "");
  return new RegExp(`action="(/payments/[^"]+/${action})"`).exec(row)?.[1] ?? "";
}

const notifications = async (storage: Storage): Promise<number> => (await storage.pendingNotifications(FAMILY_ID)).length + (await storage.sentMessages(FAMILY_ID)).length;

describe("every ledger Service has an unpaid fixture", () => {
  it("lists exactly the ledger Services", () => {
    expect(Object.keys(UNPAID_LEDGER_FIXTURES).sort()).toEqual([...LEDGER_SERVICES].sort());
  });
});

describe.each(LEDGER_SERVICES.map((service) => [service]))("%s payment with no Fee row", (service) => {
  const fixture = UNPAID_LEDGER_FIXTURES[service]!;

  it.each([["paid", "paid"], ["skip", "skipped"]] as const)("is stored as pending, then %s by the Dashboard, and the next pass leaves it", async (action, status) => {
    const { storage, deps } = await setup([service]);
    await pass(storage);
    expect(await storage.listFees(FAMILY_ID)).toEqual([]);
    expect((await heads(storage)).map((head) => head.payload.status)).toEqual(["pending"]);
    const cookie = await signIn(deps);
    const path = paymentPath(await page(deps, cookie), fixture.amount, action);
    expect(path).not.toBe("");
    const response = await handleDashboard(press(path, cookie), deps, "");
    expect(response.status).toBe(303);
    const head = await headOfAmount(storage, fixture.amount);
    expect(head.payload).toMatchObject({ status, confirmationSource: "parent_dashboard", decidedBy: "adult-one", decidedAt: NOW.toISOString(), paidOn: null });
    const count = (await events(storage)).length;
    await pass(storage);
    expect(await events(storage)).toHaveLength(count);
    expect(await notifications(storage)).toBe(0);
  });
});

describe("a payment whose ledger became stale", () => {
  it.each([["paid", "paid"], ["skip", "skipped"]] as const)("can be %s with the fallback Fee", async (action, status) => {
    const { storage, deps } = await setup(["activenow"]);
    await pass(storage);
    const stale: DashboardDeps = { ...deps, now: () => STALE };
    const cookie = await signIn(stale);
    const path = paymentPath(await page(stale, cookie), 5000, action);
    expect(path).not.toBe("");
    await handleDashboard(press(path, cookie), stale, "");
    expect((await headOfAmount(storage, 5000)).payload).toMatchObject({ status, confirmationSource: "parent_dashboard", decidedBy: "adult-one", decidedAt: STALE.toISOString() });
    const count = (await events(storage)).length;
    await pass(storage, STALE);
    expect(await events(storage)).toHaveLength(count);
    expect(await notifications(storage)).toBe(0);
  });
});

describe("the Dashboard with all Services", () => {
  it("moves the paid Payment to the paid table and the skipped Payment out of the unpaid table", async () => {
    const { storage, deps } = await setup([...LEDGER_SERVICES]);
    await pass(storage);
    const cookie = await signIn(deps);
    const before = await page(deps, cookie);
    const paid = UNPAID_LEDGER_FIXTURES.activenow!.amount;
    const skipped = UNPAID_LEDGER_FIXTURES.edusky!.amount;
    await handleDashboard(press(paymentPath(before, paid, "paid"), cookie), deps, "");
    await handleDashboard(press(paymentPath(before, skipped, "skip"), cookie), deps, "");
    const after = await page(deps, cookie);
    expect(sectionOf(before, "Unpaid")).toContain("50.00");
    expect(sectionOf(after, "Unpaid")).not.toContain("50.00");
    expect(sectionOf(after, "Unpaid")).not.toContain("80.00");
    expect(sectionOf(after, "Unpaid")).toContain("40.00");
    expect(sectionOf(after, "Paid")).toContain("50.00");
    expect(sectionOf(after, "Paid")).not.toContain("80.00");
    if (process.env.PAYMENT_DEMO === "1") {
      writeFileSync("/tmp/dashboard-derived-before.html", before);
      writeFileSync("/tmp/dashboard-derived-after.html", after);
      expect(readFileSync("/tmp/dashboard-derived-after.html", "utf8")).toBe(after);
    }
  });
});

describe("a press that must change nothing", () => {
  async function pending() {
    const { storage, deps } = await setup(["activenow"]);
    await pass(storage);
    const cookie = await signIn(deps);
    return { storage, deps, cookie, path: paymentPath(await page(deps, cookie), 5000, "paid") };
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
  const KNOWN = ["/login", "/logout", "/payments/"];

  it("is listed in this test, so a new route fails until it is checked", () => {
    expect(sourceRoutes.sort()).toEqual([...KNOWN].sort());
  });

  const paths = ["/login", "/logout", ...Object.keys(DECISION_ACTIONS).map((action) => `/payments/p1/${action}`)];

  it.each(paths.map((path) => [path]))("%s gives no session and no change to a request without a session", async (path) => {
    const { storage, deps } = await setup(["activenow"]);
    await pass(storage);
    const before = await events(storage);
    const response = await handleDashboard(form(path, "user=adult-one&token=wrong"), deps, "");
    const setCookie = response.headers.get("set-cookie") ?? "";
    expect(setCookie.split(";")[0]).toMatch(/^(payments_dashboard=)?$/);
    expect(await response.text()).not.toContain("Child One");
    expect(await events(storage)).toEqual(before);
  });

  it("presses every confirmation action on a real Payment without a session and changes nothing", async () => {
    const { storage, deps } = await setup(["activenow"]);
    await pass(storage);
    const body = await page(deps, await signIn(deps));
    const before = await events(storage);
    for (const action of Object.keys(DECISION_ACTIONS)) {
      const path = paymentPath(body, 5000, action);
      expect(path).not.toBe("");
      await handleDashboard(press(path, ""), deps, "");
    }
    expect(await events(storage)).toEqual(before);
  });
});
