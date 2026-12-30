import { limitDiagnosticResult } from "@automations/shared";
import type { NoInput } from "../input-contracts.ts";
import { ledgerDiagnosticsExport } from "../ledger-diagnostics.ts";
import { diagnosticsStore } from "./common.ts";

/**
 * Read-only: the last 10 shape records of Edusky agreement rows that the parser did not recognise. A record has the time,
 * the Account ID, the part, the row index, the key names and the value class of each key. It has no value. It reads the
 * package storage only: no fetch, no login.
 * Input: none. Any key is rejected.
 */
export default async function ledgerDiagnostics(input: NoInput = {}) {
  return limitDiagnosticResult(await ledgerDiagnosticsExport({ store: diagnosticsStore() }, input));
}
