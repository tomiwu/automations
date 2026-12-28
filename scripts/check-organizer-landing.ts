/**
 * npx tsx scripts/check-organizer-landing.ts --fixture <picker page> [--profile "Child Two"]
 * Offline trigger for the ActiveNow page between the login and the client panel. It serves the fixture as the
 * profile picker of a fake ActiveNow site, reads the ledger of one profile through the real reader, and prints
 * the requests and the result. It sends no request to a live site. It exits with 1 when the read fails.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { readActiveNowLedger } from "../packages/activities-watch/src/activenow-ledger.ts";
import { createHttp } from "../packages/activities-watch/src/http.ts";
import { ACTIVENOW_ORIGIN, activeNowSite, sentOf } from "../packages/activities-watch/src/test-fixtures-landing.ts";

const PICKER_PATH = "/role_selector/choose_user_role";

function option(name: string, fallback?: string): string {
  const index = process.argv.indexOf(name);
  const value = index >= 0 ? process.argv[index + 1] : fallback;
  if (value === undefined) throw new Error(`Missing option ${name}`);
  return value;
}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

function printRequests(runtime: ReturnType<typeof activeNowSite>): void {
  sentOf(runtime).forEach((request, index) => {
    const query = new URLSearchParams(request.query).toString();
    const fields = [...new URLSearchParams(request.body).keys()];
    const note = request.path === "/role_selector/change_role" ? ` fields=[${fields.join(",")}] csrf-header=${request.headers.has("x-csrf-token") ? "set" : "missing"}` : "";
    console.log(`request ${index + 1}: ${request.method} ${request.path}${query ? `?${query}` : ""}${note}`);
  });
}

async function main(): Promise<number> {
  const profile = option("--profile", "Child Two");
  const html = readFileSync(resolve(option("--fixture")), "utf8");
  const runtime = activeNowSite({ path: PICKER_PATH, html });
  console.log(`profile: ${profile}`);
  let failure: string | null = null;
  let rows: { date: string; kind: string; amount: number; title: string }[] = [];
  try {
    const read = await readActiveNowLedger(createHttp(runtime), ACTIVENOW_ORIGIN, { login: "login-one", password: "password one" }, profile);
    rows = read.entries;
  } catch (error) {
    failure = messageOf(error);
  }
  printRequests(runtime);
  for (const row of rows) console.log(`row: ${row.date} ${row.kind} ${row.amount} ${row.title}`);
  console.log(failure === null ? `result: ok, ${rows.length} ledger rows` : `result: error: ${failure}`);
  return failure === null ? 0 : 1;
}

process.exitCode = await main();
