import { readFileSync } from "node:fs";
import { createMemoryStorage, ledgerCheckStream, type JournalEvent } from "@automations/librus-data";
import { fakeRuntime, type Config } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { newActiveNowRun } from "./activenow-source.ts";
import { HttpStatusError, isDeterministicFailure, LedgerParseError, LedgerReadFailure } from "./ledger-failure.ts";
import { failureStateOf, nextFailureState, pauseDecision, PAUSE_AFTER, RESUME_AFTER_MS, signatureOf } from "./ledger-pause.ts";
import { runLedgerStep } from "./ledger-step.ts";
import { activityTargets } from "./targets.ts";
import { CHILD2, FAMILY_ID, NOW_ACCOUNT, SECRETS, activeNowAccount, testConfig } from "./test-fixtures.ts";

const T0 = new Date("2026-10-20T08:00:00Z");
const HOUR = 3_600_000;
const SECOND = "00000000-0000-4000-8000-0000000000a3";
const LOGIN_FORM = '<form><input type="hidden" name="authenticity_token" value="tok" /><input type="password" name="user[password]" /></form>';
const PANEL = '<nav><a href="/client_panel/settlements/index">Rozliczenia</a></nav>';
const PICKER = '<meta name="csrf-token" content="c"><a href="/role_selector/change_role?school_user_id=1"><p>Child One</p></a>';
const BAD_PAGE = "<p>other</p>";
const fixture = (name: string): string => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
const GOOD_PAGE = fixture("activenow-settlements.html");
const FUTURE = fixture("activenow-settlements-table-future.html");
/** The target element is there, but the table header is not: another parser error. */
const NO_HEADER = '<div data-client-panel-page-settlements-target="table"></div>';

type Answer = { status?: number; body: string } | "network";
type Answers = Record<string, Answer>;

/** The ActiveNow answers. The settlements page is `settlements`. */
const answers = (settlements: Answer): Answers => ({
  "GET /users/sign_in": { body: LOGIN_FORM },
  "POST /users/sign_in": { body: PICKER },
  "POST /role_selector/change_role": { body: PANEL },
  "GET /client_panel/settlements/index": settlements,
  "GET /client_panel/settlements/table": { body: FUTURE },
});

function configOf(...extra: Config["accounts"]): Config {
  const config = testConfig();
  return { ...config, accounts: [activeNowAccount, ...extra], activities: config.activities.filter((activity) => activity.account_id === NOW_ACCOUNT) };
}

const second = { ...activeNowAccount, id: SECOND, child_id: CHILD2, group: "Child One", login_secret: "CHILD2_ACTIVENOW_LOGIN", password_secret: "CHILD2_ACTIVENOW_PASSWORD" };

function setup(initial: Answers, config: Config = configOf()) {
  let current = initial;
  const paths: string[] = [];
  const runtime = fakeRuntime({
    now: T0,
    secrets: { ...SECRETS, CHILD2_ACTIVENOW_LOGIN: "login-three", CHILD2_ACTIVENOW_PASSWORD: "password three" },
    respond: (input, init) => {
      const key = `${init?.method ?? "GET"} ${new URL(input).pathname}`;
      paths.push(key);
      const answer = current[key] ?? { status: 404, body: "missing" };
      if (answer === "network") throw new TypeError("fetch failed");
      return new Response(answer.body, { status: answer.status ?? 200 });
    },
  });
  const storage = createMemoryStorage({ configs: [config], now: () => T0 });
  const targets = activityTargets(config).targets;
  const step = (hours: number, deploymentId = "deploy-a") => {
    runtime.setNow(new Date(T0.getTime() + hours * HOUR));
    return runLedgerStep({ runtime, storage, familyId: FAMILY_ID, targets, run: newActiveNowRun(), deploymentId });
  };
  const checks = async (accountId = NOW_ACCOUNT): Promise<JournalEvent[]> =>
    (await storage.listEvents(FAMILY_ID)).filter((event) => event.stream === ledgerCheckStream(accountId));
  const head = async (accountId = NOW_ACCOUNT) => (await checks(accountId)).at(-1)?.payload as Record<string, unknown> | undefined;
  const requests = () => paths.length;
  const answer = (next: Answers) => {
    current = next;
  };
  return { runtime, storage, step, checks, head, requests, answer, paths };
}

describe("pause after two identical deterministic failures", () => {
  it("pauses on the second failure, and sends no request while paused", async () => {
    const { step, head, requests } = setup(answers({ body: BAD_PAGE }));
    expect(await step(0)).toMatchObject({ failed: 1, paused: 0 });
    expect(await head()).toMatchObject({ outcome: "error", failure: { count: 1 } });
    expect((await head())?.pause).toBeUndefined();
    expect(await step(21)).toMatchObject({ failed: 1, paused: 0 });
    expect(await head()).toMatchObject({ failure: { count: PAUSE_AFTER }, pause: { since: new Date(T0.getTime() + 21 * HOUR).toISOString(), deployment: "deploy-a" } });
    const before = requests();
    expect(await step(42)).toEqual({ accounts: 1, due: 0, read: 0, changed: 0, failed: 0, paused: 1 });
    expect(await step(60)).toMatchObject({ paused: 1, read: 0 });
    expect(requests()).toBe(before);
  });

  it("logs the paused Account without a value and appends no event while paused", async () => {
    const { step, runtime, checks } = setup(answers({ body: BAD_PAGE }));
    await step(0);
    await step(21);
    const count = (await checks()).length;
    await step(42);
    expect((await checks()).length).toBe(count);
    expect(runtime.logs.map((log) => log.message)).toContain("ledger: accounts=1 due=0 read=0 changed=0 failed=0 paused=1");
    expect(runtime.logs.map((log) => log.message)).toContain(`ledger: paused activenow account ${NOW_ACCOUNT}, no request until a new deployment or 7 days`);
    expect(runtime.logs.map((log) => log.message)).toContain(`ledger: pausing activenow account ${NOW_ACCOUNT} after 2 identical failures`);
  });

  it("resumes at the first run after a new deployment and pauses again for the same error", async () => {
    const { step, head, requests } = setup(answers({ body: BAD_PAGE }));
    await step(0);
    await step(21);
    const before = requests();
    expect(await step(22, "deploy-b")).toMatchObject({ due: 1, failed: 1, paused: 0 });
    expect(requests()).toBeGreaterThan(before);
    expect(await head()).toMatchObject({ failure: { count: 3 }, pause: { deployment: "deploy-b" } });
    const after = requests();
    expect(await step(30, "deploy-b")).toMatchObject({ paused: 1, due: 0 });
    expect(requests()).toBe(after);
  });

  it("resumes seven days after the pause, not before", async () => {
    const { step, head, requests } = setup(answers({ body: BAD_PAGE }));
    await step(0);
    await step(21);
    const paused = requests();
    expect(await step(21 + RESUME_AFTER_MS / HOUR - 1)).toMatchObject({ paused: 1 });
    expect(requests()).toBe(paused);
    expect(await step(21 + RESUME_AFTER_MS / HOUR)).toMatchObject({ due: 1, failed: 1, paused: 0 });
    expect(requests()).toBeGreaterThan(paused);
    expect(await head()).toMatchObject({ pause: { since: new Date(T0.getTime() + (21 + 168) * HOUR).toISOString() } });
  });

  it("makes one attempt on resume and starts a new count when the error differs", async () => {
    const { step, head, answer } = setup(answers({ body: BAD_PAGE }));
    await step(0);
    await step(21);
    answer(answers({ body: NO_HEADER }));
    expect(await step(22, "deploy-b")).toMatchObject({ failed: 1, paused: 0 });
    expect(await head()).toMatchObject({ failure: { count: 1 } });
    expect((await head())?.pause).toBeUndefined();
  });

  it("resets the count after a success and lifts the pause", async () => {
    const { step, head, answer } = setup(answers({ body: BAD_PAGE }));
    await step(0);
    await step(21);
    answer(answers({ body: GOOD_PAGE }));
    expect(await step(22, "deploy-b")).toMatchObject({ read: 1, failed: 0, paused: 0 });
    expect(await head()).toMatchObject({ outcome: "ok" });
    expect((await head())?.failure).toBeUndefined();
    expect((await head())?.pause).toBeUndefined();
    answer(answers({ body: BAD_PAGE }));
    await step(50, "deploy-b");
    expect(await head()).toMatchObject({ failure: { count: 1 } });
    expect((await head())?.pause).toBeUndefined();
  });

  it("does not pause when a success comes between two identical failures", async () => {
    const { step, head, answer } = setup(answers({ body: BAD_PAGE }));
    await step(0);
    answer(answers({ body: GOOD_PAGE }));
    await step(21);
    answer(answers({ body: BAD_PAGE }));
    await step(42);
    expect((await head())?.pause).toBeUndefined();
    expect(await head()).toMatchObject({ failure: { count: 1 } });
  });

  it("keeps the other Accounts working", async () => {
    const { storage, step, head, requests } = setup(answers({ body: GOOD_PAGE }), configOf(second));
    await storage.appendEvents([
      {
        familyId: FAMILY_ID, childId: "c", stream: ledgerCheckStream(NOW_ACCOUNT), seq: 1, kind: "check", day: null, eventType: "LedgerChecked",
        payload: { readAt: T0.toISOString(), outcome: "error", entries: 0, error: "x", failure: { signature: "error:x", count: 2 }, pause: { since: T0.toISOString(), deployment: "deploy-a" } },
        contentHash: "h", source: "activities-watch",
      },
    ]);
    expect(await step(42)).toMatchObject({ accounts: 2, due: 1, read: 1, paused: 1 });
    expect(await head(SECOND)).toMatchObject({ outcome: "ok" });
    expect((await head())?.outcome).toBe("error");
    expect(requests()).toBeGreaterThan(0);
  });
});

describe("transient failures never pause", () => {
  it.each([
    ["HTTP 503", { status: 503, body: "down" }],
    ["HTTP 429", { status: 429, body: "slow" }],
    ["HTTP 500", { status: 500, body: "oops" }],
    ["network error", "network" as const],
  ])("%s", async (_name, settlements) => {
    const { step, head } = setup(answers(settlements));
    for (const hours of [0, 21, 42, 63, 84]) {
      expect(await step(hours)).toMatchObject({ due: 1, failed: 1, paused: 0 });
    }
    expect(await head()).toMatchObject({ outcome: "error" });
    expect((await head())?.pause).toBeUndefined();
    expect((await head())?.failure).toBeUndefined();
  });

  it("a transient failure between two identical deterministic failures breaks the count", async () => {
    const { step, head, answer } = setup(answers({ body: BAD_PAGE }));
    await step(0);
    answer(answers({ status: 503, body: "down" }));
    await step(21);
    answer(answers({ body: BAD_PAGE }));
    await step(42);
    expect(await head()).toMatchObject({ failure: { count: 1 } });
  });

  it("a transient failure on the resume attempt lifts the pause, so the next day is read again", async () => {
    const { step, head, answer } = setup(answers({ body: BAD_PAGE }));
    await step(0);
    await step(21);
    answer(answers({ status: 503, body: "down" }));
    await step(22, "deploy-b");
    expect((await head())?.pause).toBeUndefined();
    expect(await step(44, "deploy-b")).toMatchObject({ due: 1 });
  });
});

describe("the saved state is invalid", () => {
  const seed = async (storage: ReturnType<typeof setup>["storage"], extra: Record<string, unknown>) =>
    storage.appendEvents([
      {
        familyId: FAMILY_ID, childId: "c", stream: ledgerCheckStream(NOW_ACCOUNT), seq: 1, kind: "check", day: null, eventType: "LedgerChecked",
        payload: { readAt: T0.toISOString(), outcome: "error", entries: 0, ...extra }, contentHash: "h", source: "activities-watch",
      },
    ]);

  it.each([
    ["a pause that is not an object", { pause: "yes" }],
    ["a pause without a time", { pause: { deployment: "deploy-a" } }],
    ["a pause with a bad time", { pause: { since: "no", deployment: "deploy-a" } }],
  ])("tries to read again for %s, and never saves a success without a read", async (_name, extra) => {
    const { storage, step, head, requests } = setup(answers({ body: BAD_PAGE }));
    await seed(storage, extra);
    expect(await step(1)).toMatchObject({ due: 1, failed: 1 });
    expect(requests()).toBeGreaterThan(0);
    expect(await head()).toMatchObject({ outcome: "error" });
  });

  it("counts from one for a failure count that is not valid", async () => {
    const { storage, step, head } = setup(answers({ body: BAD_PAGE }));
    await seed(storage, { failure: { signature: "x", count: "many" } });
    await step(21);
    expect(await head()).toMatchObject({ failure: { count: 1 } });
  });
});

describe("failureStateOf, pauseDecision and nextFailureState", () => {
  const head = (payload: Record<string, unknown>) => ({ payload }) as unknown as JournalEvent;
  const pause = { since: T0.toISOString(), deployment: "deploy-a" };

  it("reads a valid state and drops an invalid one", () => {
    expect(failureStateOf(undefined)).toEqual({});
    expect(failureStateOf(head({ failure: { signature: "s", count: 2 }, pause }))).toEqual({ failure: { signature: "s", count: 2 }, pause });
    expect(failureStateOf(head({ failure: { signature: "s", count: 0 } }))).toEqual({});
    expect(failureStateOf(head({ failure: { signature: "s", count: 1.5 } }))).toEqual({});
    expect(failureStateOf(head({ pause: 3 }))).toEqual({ pauseInvalid: true });
  });

  it("decides between none, paused and resume", () => {
    const now = (hours: number) => new Date(T0.getTime() + hours * HOUR);
    expect(pauseDecision({}, now(1), "deploy-a")).toBe("none");
    expect(pauseDecision({ pause }, now(1), "deploy-a")).toBe("paused");
    expect(pauseDecision({ pause }, now(1), "deploy-b")).toBe("resume");
    expect(pauseDecision({ pause }, now(168), "deploy-a")).toBe("resume");
    expect(pauseDecision({ pauseInvalid: true }, now(1), "deploy-a")).toBe("resume");
  });

  it("counts identical signatures, restarts on another one and drops the state on a transient failure", () => {
    const failure = { signature: "error:a", deterministic: true };
    const first = nextFailureState({}, failure, T0, "d");
    expect(first).toEqual({ failure: { signature: "error:a", count: 1 } });
    const second = nextFailureState(first, failure, T0, "d");
    expect(second).toEqual({ failure: { signature: "error:a", count: 2 }, pause: { since: T0.toISOString(), deployment: "d" } });
    expect(nextFailureState(second, { signature: "error:b", deterministic: true }, T0, "d")).toEqual({ failure: { signature: "error:b", count: 1 } });
    expect(nextFailureState(second, { signature: "error:a", deterministic: false }, T0, "d")).toEqual({});
  });

  it("makes the same signature for the same outcome and text only", () => {
    expect(signatureOf("error", "a  b")).toBe(signatureOf("error", "a b"));
    expect(signatureOf("error", "a")).not.toBe(signatureOf("block", "a"));
  });
});

describe("isDeterministicFailure", () => {
  it("is true for parser errors and for HTTP 403 and other client errors", () => {
    expect(isDeterministicFailure(new LedgerParseError("x"))).toBe(true);
    expect(isDeterministicFailure(new LedgerReadFailure("error", "x", true))).toBe(true);
    expect(isDeterministicFailure(new HttpStatusError(403, "x"))).toBe(true);
    expect(isDeterministicFailure(new HttpStatusError(404, "x"))).toBe(true);
  });

  it("is false for network errors, timeouts, 401, 408, 429, 5xx, and unknown errors", () => {
    expect(isDeterministicFailure(new TypeError("fetch failed"))).toBe(false);
    expect(isDeterministicFailure(new DOMException("The operation timed out", "TimeoutError"))).toBe(false);
    for (const status of [401, 408, 429, 500, 502, 503, 504]) expect(isDeterministicFailure(new HttpStatusError(status, "x"))).toBe(false);
    expect(isDeterministicFailure(new LedgerReadFailure("error", "x"))).toBe(false);
    expect(isDeterministicFailure("text")).toBe(false);
  });
});
