/**
 * The display name of a Payment: the concrete organizer or activity name instead of the platform name. All data is
 * invented. Run with `PAYMENT_DEMO=1` to write the rendered Dashboard to `/tmp/display-name.html` and the stored
 * Payments to `/tmp/display-name.json`.
 */
import { writeFileSync } from "node:fs";
import { createMemoryStorage, deriveFees, paymentIdForStream, paymentStream, type Fee, type LedgerSnapshot, type MemoryStorage } from "@automations/librus-data";
import { fakeRuntime, type Account, type Activity, type Config } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { handleDashboard, tokenDigest } from "./dashboard.ts";
import { deriveNamedFees, displayNameOf, type NameInput } from "./display-name.ts";
import { listEffectiveFees } from "./effective-fees.ts";
import { createConfigFeeSource } from "./fee-source.ts";
import { prepareLedgerPass } from "./ledger-pass.ts";
import { LEDGER_SERVICES } from "./ledger-view.ts";
import { previewPayments } from "./preview-payments.ts";
import { runPaymentsWatch } from "./run.ts";
import { storedPaymentsExport } from "./stored-payments.ts";
import { ACCOUNT_ACTIVENOW, ACCOUNT_EDUSKY, ACCOUNT_MONDO, account, config, CHILD1, entry, FAMILY_ID, NOW, realFee, seedLedger, snapshot } from "./test-fixtures/ledger.ts";

const activity = (name: string, overrides: Partial<Activity> = {}): Activity => ({
  id: `act-${name}`,
  family_id: FAMILY_ID,
  child_id: CHILD1,
  account_id: ACCOUNT_EDUSKY,
  name,
  weekday: 1,
  start_time: "15:00",
  end_time: "16:00",
  place: null,
  enabled: true,
  ...overrides,
});

const edusky = (origin = "https://example-school.edusky.example.org"): Account => ({ ...account(ACCOUNT_EDUSKY, "edusky"), origin });

const eduskySnapshot = (overrides: Partial<LedgerSnapshot> = {}): LedgerSnapshot =>
  snapshot(ACCOUNT_EDUSKY, { service: "edusky", entries: [entry("2026-12-12", "AB12CD34/2026", 8000)], ...overrides });

const input = (overrides: Partial<NameInput> = {}): NameInput => ({
  account: edusky(),
  snapshot: eduskySnapshot(),
  activities: [],
  childName: "Child One",
  title: "AB12CD34/2026",
  ...overrides,
});

describe("displayNameOf", () => {
  it("uses the organizer of the real Fee that owns the payment first", () => {
    const owner = realFee({ organizer: "Owner Organizer", accountId: ACCOUNT_EDUSKY });
    const display = { organizerName: "Saved Organizer" };
    expect(displayNameOf(input({ owner, snapshot: eduskySnapshot({ display }) }))).toBe("Owner Organizer");
  });

  it("ignores a real Fee with a blank organizer", () => {
    const owner = realFee({ organizer: "  " });
    expect(displayNameOf(input({ owner, snapshot: eduskySnapshot({ display: { organizerName: "Saved Organizer" } }) }))).toBe("Saved Organizer");
  });

  it("uses the organizer name saved in the ledger, with the course when it differs", () => {
    const display = { organizerName: "Example School", courses: { "AB12CD34/2026": "Piano" } };
    expect(displayNameOf(input({ snapshot: eduskySnapshot({ display }) }))).toBe("Example School - Piano");
  });

  it("adds no course that equals the organizer name", () => {
    const display = { organizerName: "Example School", courses: { "AB12CD34/2026": "example school" } };
    expect(displayNameOf(input({ snapshot: eduskySnapshot({ display }) }))).toBe("Example School");
  });

  it("uses the transfer recipient name of an Edusky ledger before the host name", () => {
    const transfer = { recipientName: "Example Foundation" };
    expect(displayNameOf(input({ snapshot: eduskySnapshot({ transfer }) }))).toBe("Example Foundation");
  });

  it("uses the first label of the Edusky origin when there is no recipient name", () => {
    expect(displayNameOf(input())).toBe("Example School");
    expect(displayNameOf(input({ account: edusky("https://example-school.edusky.example.org/") }))).toBe("Example School");
  });

  it("does not take the recipient name or the host name of another service", () => {
    const other = { ...account(ACCOUNT_ACTIVENOW, "activenow"), origin: "https://example-school.activenow.example.org" };
    const transfer = { recipientName: "Example Foundation" };
    const read = input({ account: other, snapshot: snapshot(ACCOUNT_ACTIVENOW, { transfer }), title: undefined });
    expect(displayNameOf(read)).toBe("ActiveNow");
  });

  it("skips an origin label that names the platform", () => {
    expect(displayNameOf(input({ account: edusky("https://edusky.example.org") }))).toBe("Edusky");
    expect(displayNameOf(input({ account: edusky("https://www.edusky.example.org") }))).toBe("Edusky");
    expect(displayNameOf(input({ account: edusky("https://edusky.pl") }))).toBe("Edusky");
  });

  it("uses the name of the one enabled activity of the same account and child", () => {
    const activities = [
      activity("Piano"),
      activity("Disabled Chess", { enabled: false }),
      activity("Other Account Judo", { account_id: ACCOUNT_MONDO }),
      activity("Other Child Dance", { child_id: "other-child" }),
    ];
    const read = input({ account: edusky("https://edusky.example.org"), activities });
    expect(displayNameOf(read)).toBe("Piano");
  });

  it("counts an activity with several weekdays one time", () => {
    const activities = [activity("Piano"), activity("piano", { weekday: 3 })];
    expect(displayNameOf(input({ account: edusky("https://edusky.example.org"), activities }))).toBe("Piano");
  });

  it("adds the activity to the organizer name", () => {
    expect(displayNameOf(input({ activities: [activity("Piano")] }))).toBe("Example School - Piano");
  });

  it("picks the activity that the charge title names when several match", () => {
    const activities = [activity("Piano"), activity("Chess")];
    const read = input({ activities, title: "Piano lessons December" });
    expect(displayNameOf(read)).toBe("Example School - Piano");
  });

  it("uses the organizer name when several activities match and none can be selected", () => {
    const activities = [activity("Piano"), activity("Chess")];
    expect(displayNameOf(input({ activities }))).toBe("Example School");
  });

  it("falls to the charge title for ActiveNow when several activities match and there is no organizer name", () => {
    const other = account(ACCOUNT_ACTIVENOW, "activenow");
    const activities = [activity("Piano", { account_id: other.id }), activity("Chess", { account_id: other.id })];
    const read = input({ account: other, snapshot: snapshot(ACCOUNT_ACTIVENOW), activities, title: "Lessons December 2026" });
    expect(displayNameOf(read)).toBe("Lessons December 2026");
  });

  it("uses the charge title for ActiveNow when there is no activity", () => {
    const other = account(ACCOUNT_ACTIVENOW, "activenow");
    expect(displayNameOf(input({ account: other, snapshot: snapshot(ACCOUNT_ACTIVENOW), title: "Dance December" }))).toBe("Dance December");
  });

  it("uses the platform name only when no concrete name exists", () => {
    const read = input({ account: edusky("https://edusky.example.org"), title: undefined });
    expect(displayNameOf(read)).toBe("Edusky");
  });

  it("ignores a saved course that is not a text or that is inherited, and does not stop", () => {
    const inherited = input({ snapshot: eduskySnapshot({ display: { courses: { "AB12CD34/2026": "Piano" } } }), title: "constructor" });
    expect(displayNameOf(inherited)).toBe("Example School");
    const broken = { courses: { "AB12CD34/2026": 42 } } as unknown as LedgerSnapshot["display"];
    expect(displayNameOf(input({ snapshot: eduskySnapshot({ display: broken }) }))).toBe("Example School");
  });

  it("never uses an agreement number, a payer ID or a child name", () => {
    const owner = realFee({ organizer: "Child One", payerId: null });
    const withOwner = input({ owner, account: edusky("https://edusky.example.org") });
    expect(displayNameOf(withOwner)).toBe("Edusky");
    const payer = realFee({ organizer: "PAYER-77", payerId: "payer-77" });
    expect(displayNameOf({ ...withOwner, owner: payer })).toBe("Edusky");
    const number = input({ account: edusky("https://edusky.example.org"), snapshot: eduskySnapshot({ transfer: { recipientName: "AB12CD34/2026" } }) });
    expect(displayNameOf(number)).toBe("Edusky");
    const course = input({ snapshot: eduskySnapshot({ display: { courses: { "AB12CD34/2026": "Child One" } } }) });
    expect(displayNameOf(course)).toBe("Example School");
  });
});

/** One fixture that gives a concrete name and one that gives the platform name, for each ledger service. */
interface ServiceFixture {
  concrete: NameInput;
  fallback: NameInput;
  name: string;
  platform: string;
}

const FIXTURES: Record<string, ServiceFixture> = {
  activenow: {
    concrete: input({ account: account(ACCOUNT_ACTIVENOW, "activenow"), snapshot: snapshot(ACCOUNT_ACTIVENOW), activities: [activity("Piano", { account_id: ACCOUNT_ACTIVENOW })], title: undefined }),
    fallback: input({ account: account(ACCOUNT_ACTIVENOW, "activenow"), snapshot: snapshot(ACCOUNT_ACTIVENOW), title: undefined }),
    name: "Piano",
    platform: "ActiveNow",
  },
  edusky: {
    concrete: input({ snapshot: eduskySnapshot({ display: { organizerName: "Example School" } }) }),
    fallback: input({ account: edusky("https://edusky.example.org"), title: undefined }),
    name: "Example School",
    platform: "Edusky",
  },
  mondo: {
    concrete: input({ account: account(ACCOUNT_MONDO, "mondo"), snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo" }), owner: realFee({ organizer: "Example Club" }), title: undefined }),
    fallback: input({ account: account(ACCOUNT_MONDO, "mondo"), snapshot: snapshot(ACCOUNT_MONDO, { service: "mondo" }), title: undefined }),
    name: "Example Club",
    platform: "Mondo",
  },
};

describe("every ledger service", () => {
  it("has a fixture for a concrete name and a fixture for the fallback", () => {
    expect(Object.keys(FIXTURES).sort()).toEqual([...LEDGER_SERVICES].sort());
  });

  it.each(LEDGER_SERVICES)("%s gives a concrete name, then the platform name", (service) => {
    const fixture = FIXTURES[service]!;
    expect(displayNameOf(fixture.concrete)).toBe(fixture.name);
    expect(displayNameOf(fixture.fallback)).toBe(fixture.platform);
  });
});

const accounts = [account(ACCOUNT_ACTIVENOW, "activenow"), edusky(), account(ACCOUNT_MONDO, "mondo")];
const fullConfig = (activities: Activity[] = []): Config => ({ ...config(accounts), activities });
const snapshots = (): LedgerSnapshot[] => [
  snapshot(ACCOUNT_ACTIVENOW, { entries: [entry("2026-12-15", "Dance December", 12000)] }),
  eduskySnapshot({ display: { courses: { "AB12CD34/2026": "Piano" } } }),
  snapshot(ACCOUNT_MONDO, { service: "mondo", balance: -15000 }),
];

describe("deriveNamedFees", () => {
  it("names each derived Fee and keeps its ID", () => {
    const named = deriveNamedFees(snapshots(), fullConfig(), [], "2026-12-10");
    const plain = deriveFees(snapshots(), accounts, [], "2026-12-10");
    expect(named.map((fee) => fee.organizer)).toEqual(["Dance December", "Example School - Piano", "Mondo"]);
    expect(named.map((fee) => fee.id)).toEqual(plain.map((fee) => fee.id));
    expect(named.map((fee) => [fee.title, fee.amounts, fee.dueDay, fee.service])).toEqual(plain.map((fee) => [fee.title, fee.amounts, fee.dueDay, fee.service]));
  });

  it("gives the balance Fee the organizer of the real Fee of the Account", () => {
    const owner = realFee({ organizer: "Example Club", accountId: ACCOUNT_MONDO });
    const named = deriveNamedFees(snapshots(), fullConfig(), [owner], "2026-12-10");
    expect(named.find((fee) => fee.service === "mondo")?.organizer).toBe("Example Club");
  });

  it("does not change a payment ID when the display name changes", () => {
    const before = deriveNamedFees(snapshots(), fullConfig(), [], "2026-12-10");
    const after = deriveNamedFees(snapshots(), fullConfig([activity("Chess", { account_id: ACCOUNT_ACTIVENOW })]), [], "2026-12-10");
    const changed = deriveNamedFees([{ ...snapshots()[1]!, display: { organizerName: "Renamed School" } }], fullConfig(), [], "2026-12-10");
    expect(after.map((fee) => fee.organizer)).not.toEqual(before.map((fee) => fee.organizer));
    expect(changed[0]!.organizer).toBe("Renamed School");
    const idsOf = (fees: Fee[]): string[] => fees.map((fee) => paymentIdForStream(paymentStream(fee.childId, fee.id, "2026-12")));
    expect(idsOf(after)).toEqual(idsOf(before));
    expect(idsOf(changed)).toEqual([idsOf(before)[1]]);
  });
});

async function seeded(activities: Activity[] = []): Promise<MemoryStorage> {
  const storage = createMemoryStorage({ configs: [fullConfig(activities)], now: () => NOW });
  await seedLedger(storage, { accountId: ACCOUNT_ACTIVENOW, snapshot: snapshots()[0]! });
  await seedLedger(storage, { accountId: ACCOUNT_EDUSKY, snapshot: snapshots()[1]! });
  await seedLedger(storage, { accountId: ACCOUNT_MONDO, snapshot: snapshots()[2]! });
  return storage;
}

async function pass(storage: MemoryStorage, now: Date = NOW) {
  const runtime = fakeRuntime({ now });
  const prepared = await prepareLedgerPass({ runtime, storage, familyId: FAMILY_ID, remindersEnabled: false, journalPrimary: true, fallback: createConfigFeeSource() });
  const failures = await runPaymentsWatch({
    runtime, storage, messenger: { send: async () => undefined }, familyId: FAMILY_ID, source: prepared.source, derivedFees: prepared.derivedFees,
    journalPrimary: true, remindersEnabled: false,
  });
  expect(failures).toEqual([]);
}

const heads = (storage: MemoryStorage) => storage.listHeads(FAMILY_ID, { kinds: ["payment"] });

describe("the scheduled run", () => {
  it("stores the display name in the organizer field and keeps it on a second run", async () => {
    const storage = await seeded();
    await pass(storage);
    const first = await heads(storage);
    expect(first.map((head) => head.payload.organizer).sort()).toEqual(["Dance December", "Example School - Piano", "Mondo"]);
    await pass(storage);
    expect((await heads(storage)).map((head) => head.seq)).toEqual(first.map((head) => head.seq));
  });

  it("updates an old payment once, also a paid one, and keeps status, amount and decision", async () => {
    const storage = await seeded();
    await pass(storage);
    const [target] = (await heads(storage)).filter((head) => head.payload.organizer === "Example School - Piano");
    const old = { ...target!, seq: target!.seq + 1, eventType: "PaymentPaid", contentHash: "old", payload: { ...target!.payload, organizer: "Edusky", status: "paid", decidedAt: "2026-12-11T08:00:00.000Z", decidedBy: "1000001" } };
    await storage.appendEvents([old]);
    await pass(storage);
    const [updated] = (await heads(storage)).filter((head) => head.stream === target!.stream);
    expect(updated).toMatchObject({ seq: old.seq + 1, eventType: "PaymentChanged" });
    expect(updated!.payload).toMatchObject({ organizer: "Example School - Piano", status: "paid", amount: 8000, decidedAt: "2026-12-11T08:00:00.000Z", decidedBy: "1000001" });
    await pass(storage);
    expect((await heads(storage)).find((head) => head.stream === target!.stream)!.seq).toBe(updated!.seq);
  });

  it("gives a pending old payment one new event, not two", async () => {
    const storage = await seeded();
    await pass(storage);
    const [target] = (await heads(storage)).filter((head) => head.payload.organizer === "Dance December");
    await storage.appendEvents([{ ...target!, seq: target!.seq + 1, eventType: "PaymentChanged", contentHash: "old", payload: { ...target!.payload, organizer: "ActiveNow" } }]);
    await pass(storage);
    const head = (await heads(storage)).find((item) => item.stream === target!.stream)!;
    expect(head.seq).toBe(target!.seq + 2);
    expect(head.payload.organizer).toBe("Dance December");
  });

  it("uses the same name in listEffectiveFees, the preview and ./stored-payments", async () => {
    const storage = await seeded();
    await pass(storage);
    const fees = await listEffectiveFees(storage, FAMILY_ID, { journalPrimary: true, now: NOW });
    const stored = await storedPaymentsExport({ runtime: fakeRuntime({ now: NOW }), storage, familyId: FAMILY_ID }, {});
    const preview = await previewPayments({ storage, familyId: FAMILY_ID, now: () => NOW });
    const names = stored.payments.map((payment) => payment.organizer).sort();
    const concrete = ["Dance December", "Example School - Piano"];
    // The Mondo balance Payment has no due day. `./stored-payments` returns it too (#368).
    expect(names).toEqual([...concrete, "Mondo"]);
    expect(preview.items.map((item) => item.organizer).sort()).toEqual([...concrete, "Mondo"]);
    expect(fees.filter((fee) => fee.id.startsWith("ledger-")).map((fee) => fee.organizer).sort()).toEqual([...concrete, "Mondo"]);
  });
});

describe("demo output", () => {
  it.runIf(process.env.PAYMENT_DEMO === "1")("writes the rendered Dashboard to /tmp/display-name.html", async () => {
    const storage = await seeded();
    await pass(storage);
    const token = "example-token-one";
    const deps = { storage, familyId: FAMILY_ID, now: () => NOW, readJournal: true, journalPrimary: true, allowlist: [{ user: "adult-one", tokenDigest: await tokenDigest(token) }] };
    const login = new Request("https://example.test/login", { method: "POST", body: `user=adult-one&token=${token}`, headers: { "content-type": "application/x-www-form-urlencoded" } });
    const cookie = ((await handleDashboard(login, deps, "")).headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    const page = await handleDashboard(new Request("https://example.test/", { headers: { cookie } }), deps, "");
    const html = await page.text();
    writeFileSync("/tmp/display-name.html", html);
    const stored = await storedPaymentsExport({ runtime: fakeRuntime({ now: NOW }), storage, familyId: FAMILY_ID }, {});
    writeFileSync("/tmp/display-name.json", `${JSON.stringify(stored.payments.map((payment) => ({ organizer: payment.organizer, month: payment.month, amount: payment.amount, status: payment.status })), null, 2)}\n`);
    expect(html).toContain("Example School - Piano");
  });
});
