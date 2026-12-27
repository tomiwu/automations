/**
 * Offline demo of the ledger pause and the redacted diagnostics. It runs the ledger step and the payment view
 * with a fake storage, a fake clock and fake HTTP answers from a fixture. It uses no network.
 *
 *   npx tsx packages/activities-watch/src/ledger-pause-demo.ts packages/activities-watch/src/fixtures/ledger-pause-diagnostics.json
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createMemoryStorage, ledgerCheckStream, type MemoryStorage } from "@automations/librus-data";
import { fakeRuntime, type Account, type Activity, type Config, type FakeRuntime } from "@automations/shared";
import { previewPayments } from "../../payments-watch/src/preview-payments.ts";
import { newActiveNowRun } from "./activenow-source.ts";
import { failureStateOf } from "./ledger-pause.ts";
import { runLedgerStep } from "./ledger-step.ts";
import { activityTargets, type ActivityTarget } from "./targets.ts";
import { FAMILY_ID, SECRETS, activeNowAccount, choirActivity, eduskyAccount, testConfig } from "./test-fixtures.ts";

interface FakeResponse {
  status?: number;
  contentType?: string;
  body?: string;
  /** A file in the `fixtures` folder, when the body is long. */
  bodyFile?: string;
}

interface TimelineStep {
  label: string;
  /** Hours after the start of the demo. */
  hours: number;
  deployment: string;
  /** True: the `fixed` answers replace the ones of the same key. */
  fixed?: boolean;
}

export interface DemoFixture {
  origins: { activenow: string; edusky: string; mondo: string; mondoTwo: string };
  markers: string[];
  responses: Record<string, FakeResponse>;
  fixed: Record<string, FakeResponse>;
  timeline: TimelineStep[];
}

const START = new Date("2026-10-20T08:00:00Z");
const HOUR_MS = 3_600_000;
const MONDO_ID = "00000000-0000-4000-8000-0000000000a3";
const MONDO_TWO_ID = "00000000-0000-4000-8000-0000000000a4";
const FIXTURE_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "fixtures");

const bodyOf = (response: FakeResponse): string => (response.bodyFile ? readFileSync(resolve(FIXTURE_DIR, response.bodyFile), "utf8") : (response.body ?? ""));

function accountsOf(fixture: DemoFixture): Account[] {
  const mondo: Account = { ...activeNowAccount, id: MONDO_ID, service: "mondo", origin: fixture.origins.mondo, group: "Child One", login_secret: "CHILD1_MONDO_LOGIN", password_secret: "CHILD1_MONDO_PASSWORD" };
  const mondoTwo: Account = { ...mondo, id: MONDO_TWO_ID, origin: fixture.origins.mondoTwo, login_secret: "CHILD1_MONDO_TWO_LOGIN", password_secret: "CHILD1_MONDO_TWO_PASSWORD" };
  return [{ ...activeNowAccount, origin: fixture.origins.activenow }, { ...eduskyAccount, origin: fixture.origins.edusky }, mondo, mondoTwo];
}

function configOf(fixture: DemoFixture): Config {
  const accounts = accountsOf(fixture);
  const activities: Activity[] = accounts.map((account, index) => ({ ...choirActivity, id: `activity-${index}`, account_id: account.id, child_id: account.child_id }));
  return { ...testConfig(), accounts, activities };
}

const SERVICE_SECRETS = { ...SECRETS, CHILD1_MONDO_LOGIN: "mondo-one", CHILD1_MONDO_PASSWORD: "mondo pass", CHILD1_MONDO_TWO_LOGIN: "mondo-two", CHILD1_MONDO_TWO_PASSWORD: "mondo pass two" };

/** The fake HTTP: answers by `METHOD origin+path`, from the current answers. */
function fakeRuntimeOf(answers: () => Record<string, FakeResponse>): FakeRuntime {
  return fakeRuntime({
    now: START,
    secrets: SERVICE_SECRETS,
    respond: (input, init) => {
      const url = new URL(input);
      const answer = answers()[`${init?.method ?? "GET"} ${url.origin}${url.pathname}`] ?? { status: 404, body: "missing" };
      return new Response(bodyOf(answer), { status: answer.status ?? 200, headers: { "content-type": answer.contentType ?? "text/html" } });
    },
  });
}

const labelOf = (fixture: DemoFixture, origin: string): string => Object.entries(fixture.origins).find(([, value]) => value === origin)?.[0] ?? "other";

/** The number of requests of one run, by service. */
function requestCounts(fixture: DemoFixture, runtime: FakeRuntime, from: number): string {
  const counts = new Map<string, number>(Object.keys(fixture.origins).map((name) => [name, 0]));
  for (const { input } of runtime.requests.slice(from)) {
    const label = labelOf(fixture, new URL(input).origin);
    counts.set(label, (counts.get(label) ?? 0) + 1);
  }
  return [...counts].map(([name, count]) => `${name}=${count}`).join(" ");
}

async function stateLines(storage: MemoryStorage, targets: readonly ActivityTarget[]): Promise<string[]> {
  const heads = await storage.listHeads(FAMILY_ID, { streams: targets.map(({ account }) => ledgerCheckStream(account.id)) });
  return targets.map(({ account }) => {
    const head = heads.find((candidate) => candidate.stream === ledgerCheckStream(account.id));
    const state = failureStateOf(head);
    const outcome = String(head?.payload.outcome ?? "none");
    const pause = state.pause ? `paused since ${state.pause.since} (deployment ${state.pause.deployment})` : "not paused";
    return `  state ${account.service} ${shortId(account)}: last outcome=${outcome} failures=${state.failure?.count ?? 0} ${pause}`;
  });
}

const shortId = (account: Account): string => `a${account.id.slice(-1)}`;

async function paymentLines(storage: MemoryStorage, now: Date): Promise<string[]> {
  const preview = await previewPayments({ storage, familyId: FAMILY_ID, now: () => now });
  const items = preview.items.map((item) => `  payment view ${item.organizer} ${item.child}: ${item.status}${item.reason ? ` (${item.reason})` : ""}${item.amount === null ? "" : ` amount=${item.amount}`}`);
  return [...items, `  payment view summary: could_not_check=${preview.summary.could_not_check} due=${preview.summary.due} upcoming=${preview.summary.upcoming}`];
}

/** The log lines of the step that the demo shows: pause, resume and diagnostics. */
const shownLog = (message: string): boolean => /^ledger( diagnostics| read failed|: (paused|pausing|resuming))/.test(message);

interface Context {
  fixture: DemoFixture;
  runtime: FakeRuntime;
  storage: MemoryStorage;
  targets: ActivityTarget[];
  current: { answers: Record<string, FakeResponse> };
}

async function runStep(context: Context, step: TimelineStep): Promise<string[]> {
  const { fixture, runtime, storage, targets } = context;
  context.current.answers = step.fixed ? { ...fixture.responses, ...fixture.fixed } : fixture.responses;
  runtime.setNow(new Date(START.getTime() + step.hours * HOUR_MS));
  const requestsBefore = runtime.requests.length;
  const logsBefore = runtime.logs.length;
  const summary = await runLedgerStep({ runtime, storage, familyId: FAMILY_ID, targets, run: newActiveNowRun(), deploymentId: step.deployment });
  const logs = runtime.logs.slice(logsBefore).filter((log) => shownLog(log.message)).map((log) => `  log ${log.level}: ${log.message}`);
  return [
    `== ${step.label} (+${step.hours}h, deployment ${step.deployment}) ==`,
    `  summary: accounts=${summary.accounts} due=${summary.due} read=${summary.read} failed=${summary.failed} paused=${summary.paused}`,
    `  requests: ${requestCounts(fixture, runtime, requestsBefore)}`,
    ...logs,
    ...(await stateLines(storage, targets)),
    ...(await paymentLines(storage, runtime.now())),
  ];
}

/** Fails when one of the personal-data markers is in the output. */
function checkMarkers(fixture: DemoFixture, lines: readonly string[]): string[] {
  const found = fixture.markers.filter((marker) => lines.some((line) => line.includes(marker)));
  if (found.length > 0) throw new Error(`personal-data markers in the demo output: ${found.length}`);
  return [`personal-data markers checked: ${fixture.markers.length}, found in the output: 0`];
}

/** Runs the whole timeline and returns the output lines. It throws when a marker is in the output. */
export async function runDemo(fixture: DemoFixture): Promise<string[]> {
  const config = configOf(fixture);
  const current = { answers: fixture.responses };
  const runtime = fakeRuntimeOf(() => current.answers);
  const storage = createMemoryStorage({ configs: [config], now: () => runtime.now() });
  const context: Context = { fixture, runtime, storage, targets: activityTargets(config).targets, current };
  const lines: string[] = [`ledger pause demo: ${context.targets.length} accounts, fake clock, fake HTTP, no network`];
  for (const step of fixture.timeline) lines.push(...(await runStep(context, step)));
  return [...lines, ...checkMarkers(fixture, lines)];
}

/** The CLI: reads the fixture file of the first argument and prints the output. */
export async function main(argv: readonly string[]): Promise<void> {
  const path = argv[0];
  if (!path) throw new Error("Usage: ledger-pause-demo.ts <fixture.json>");
  const fixture = JSON.parse(readFileSync(resolve(path), "utf8")) as DemoFixture;
  console.log((await runDemo(fixture)).join("\n"));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main(process.argv.slice(2));
