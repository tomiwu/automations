// Unit tests for loop-policy.mts. No network, no git. Run: npx tsx .sandcastle/loop-policy-test.mts
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CURSOR_FALLBACK_MODELS, CURSOR_REVIEW_MODEL_DEFAULT, buildAgentChain, cursorFallbackModels, cursorReviewModel, isForbiddenModel, modelFamily,
  agentBeforePhase, effortFor, isFormatOnlyFailure, limitWait, nextAgentAfterStall, parseResetAt, phaseOfName, sleepUntil, stallKind, writeStatus,
} from "./loop-policy.mts";

let fails = 0;
const check = (name: string, ok: boolean, detail = "") => {
  if (ok) console.log(`ok   ${name}`);
  else { console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`); fails++; }
};
const iso = (ms: number | undefined) => (ms === undefined ? "undefined" : new Date(ms).toISOString());

// 2026-11-13 09:32 UTC (10:32 CET).
const now = Date.UTC(2026, 10, 13, 9, 32);
const msg = "You've hit your 5-hour limit · resets 1:30pm (UTC)";
check("reset: 1:30pm (UTC) today", iso(parseResetAt(msg, now)) === "2026-11-13T13:30:00.000Z", iso(parseResetAt(msg, now)));
check("reset: 3:30am (UTC) is tomorrow", iso(parseResetAt("resets 3:30am (UTC)", now)) === "2026-11-14T03:30:00.000Z", iso(parseResetAt("resets 3:30am (UTC)", now)));
check("reset: 18:50 Europe/Warsaw (CET, UTC+1)", iso(parseResetAt("resets 18:50 (Europe/Warsaw)", now)) === "2026-11-13T17:50:00.000Z", iso(parseResetAt("resets 18:50 (Europe/Warsaw)", now)));
check("reset: 7pm without a zone is UTC", iso(parseResetAt("limit · resets 7pm", now)) === "2026-11-13T19:00:00.000Z");
check("reset: 12am is midnight", iso(parseResetAt("resets 12am (UTC)", now)) === "2026-11-14T00:00:00.000Z");
check("reset: relative 'resets in 2 hours'", parseResetAt("It resets in 2 hours.", now) === now + 7_200_000);
check("reset: relative 'resets in 1 day'", parseResetAt("It resets in 1 day.", now) === now + 86_400_000);
check("reset: no time -> undefined", parseResetAt("rate limit, try later", now) === undefined);
check("reset: a bare number is not a time", parseResetAt("the counter resets 3 times", now) === undefined);
check("reset: unknown zone -> undefined", parseResetAt("resets 6:30pm (Mars/Olympus)", now) === undefined);

const w = limitWait(msg, now, 30);
check("wait: until reset + 2 min", iso(w.untilMs) === "2026-11-13T13:32:00.000Z", iso(w.untilMs));
check("wait: no reset -> fixed pause", limitWait("overloaded", now, 30).untilMs === now + 30 * 60_000);
check("wait: capped at 6 h", limitWait("It resets in 3 days.", now, 30).untilMs === now + 6 * 3_600_000);

const chain = ["Claude Code (claude-opus-5-5)", "Claude Code (claude-sonnet-5-5)", "Cursor CLI (composer-2.5)", "Cursor CLI (cursor-grok-4.5-high)"];
check("chain: Claude limit on Opus skips Sonnet", nextAgentAfterStall(chain, 0, msg) === 2);
check("chain: other Opus error -> Sonnet", nextAgentAfterStall(chain, 0, "model not found") === 1);
check("chain: Composer stall -> Grok", nextAgentAfterStall(chain, 2, "usage limit") === 3);
check("chain: last agent -> -1", nextAgentAfterStall(chain, 3, "x") === -1);
check("chain: Claude-only chain + limit -> -1 (pause)", nextAgentAfterStall(["Claude Code (claude-fable-5-2)"], 0, msg) === -1);
check("back to Claude after the reset", agentBeforePhase(chain, 2, now - 1, now) === 0);
check("stay on Composer before the reset", agentBeforePhase(chain, 2, now + 60_000, now) === 2);
check("stay on Claude when no limit is known", agentBeforePhase(chain, 1, undefined, now) === 1);

// #266: the two crashes of 2026-11-21 are stalls now; ordinary errors are not.
const cursorBadKey = "AgentError: cursor exited with code 1:\n\u001b[33m⚠ Warning: The provided API key is invalid.\u001b[0m";
const idle = "AgentIdleTimeoutError: Agent idle for 1800 seconds — no output received. Consider increasing the idle timeout with --idle-timeout.";
check("stall: Cursor invalid API key -> auth", stallKind(cursorBadKey) === "auth");
check("stall: Claude 'Invalid API key · Please run /login' -> auth", stallKind("Invalid API key · Please run /login") === "auth");
check("stall: idle timeout -> idle", stallKind(idle) === "idle");
check("stall: Claude 5-hour limit -> limit", stallKind(msg) === "limit");
check("stall: Cursor out of fast requests -> limit", stallKind("You are out of fast requests") === "limit");
check("stall: TypeError is not a stall", stallKind("TypeError: Cannot read properties of undefined (reading 'x')") === undefined);
check("stall: model not found is not a stall", stallKind("AgentError: claude exited with code 1: model not found") === undefined);
check("stall: a sandbox error is not a stall", stallKind("Error: podman: no such container sandcastle-1") === undefined);
check("chain: Cursor invalid key -> Opus", nextAgentAfterStall(["Cursor CLI (composer-2.5-fast)", ...chain.slice(0, 2)], 0, cursorBadKey) === 1);
check("chain: Claude login error on Opus skips Sonnet", nextAgentAfterStall(chain, 0, "Invalid API key · Please run /login") === 2);
check("chain: idle Opus -> Sonnet", nextAgentAfterStall(chain, 0, idle) === 1);
check("chain: Claude-only chain + login error -> -1 (pause)", nextAgentAfterStall(chain.slice(0, 2), 0, "Invalid API key") === -1);

const fmtLog = "== fmt\nDiff in /home/agent/crates/ui/src/lib.rs at line 4:\n-fn a(){}\n+fn a() {}\n";
const clippyLog = "error: this `if` has identical blocks\n  = help: for further information visit https://rust-lang.github.io/rust-clippy/master/index.html#if_same_then_else\n  = note: `-D clippy::if-same-then-else` implied by `-D warnings`";
const testLog = "test widgets::clothes ... FAILED\ntest result: FAILED. 1 passed; 1 failed";
check("format-only: rustfmt diff", isFormatOnlyFailure(fmtLog));
check("format-only: clippy lint", isFormatOnlyFailure(clippyLog));
check("format-only: failed test is not format-only", !isFormatOnlyFailure(`${fmtLog}${testLog}`));
check("format-only: compile error is not format-only", !isFormatOnlyFailure("error[E0004]: non-exhaustive patterns: `DrawPart::Chrome` not covered"));
check("effort: implementer high", effortFor("implementer", {}) === "high");
check("effort: format fixer low", effortFor("fixer-format", {}) === "low");
check("effort: env override", effortFor("reviewer", { EFFORT_REVIEWER: "xhigh" }) === "xhigh");
check("effort: bad env value ignored", effortFor("fixer", { EFFORT_FIXER: "turbo" }) === "medium");
check("phase: fixer with fmt log -> fixer-format", phaseOfName("fixer-1", fmtLog) === "fixer-format");
check("phase: fixer with test log -> fixer", phaseOfName("fixer-2", testLog) === "fixer");

// #382: model rule of 2027-01-01.
const rule = ["claude-opus-5-6-high", "gpt-6.3-astra-high"];
const v04 = ["gemini-4-hydrogen-medium", "gpt-6-luna-medium", "claude-haiku-5-5-medium", "gemini-4-neon-medium", "gpt-6.1-sol-medium", "claude-sonnet-5-5-medium", "claude-opus-5-5-medium"];
check("2027-01-01: default Cursor fallback order", JSON.stringify(CURSOR_FALLBACK_MODELS) === JSON.stringify(rule), CURSOR_FALLBACK_MODELS.join(","));
check("2027-01-01: no env -> defaults", JSON.stringify(cursorFallbackModels({})) === JSON.stringify(rule));
check("2027-01-01: old v0.4 defaults are not the new default", JSON.stringify(v04) !== JSON.stringify(CURSOR_FALLBACK_MODELS));
const claudeOnly = ["claude-sonnet-5-5"];
const def = buildAgentChain({ claudeModels: claudeOnly, cursorModels: cursorFallbackModels({}), cursorReady: true, cursorFirst: false });
check("2027-01-01: default chain is Claude first, then Opus 5.6, then Astra",
  def.join(" -> ") === ["Claude Code (claude-sonnet-5-5)", ...rule.map((m) => "Cursor CLI (" + m + ")")].join(" -> "), def.join(" -> "));
const cur = buildAgentChain({ claudeModels: claudeOnly, cursorModels: cursorFallbackModels({}), cursorReady: true, cursorFirst: true });
check("2027-01-01: AGENT=cursor puts the Cursor fallback order first, then Claude", cur[0] === "Cursor CLI (claude-opus-5-6-high)" && cur.at(-1) === "Claude Code (claude-sonnet-5-5)" && cur.length === 3);
check("2027-01-01: no Cursor key or CURSOR_FALLBACK=0 -> Claude only", buildAgentChain({ claudeModels: claudeOnly, cursorModels: rule, cursorReady: false, cursorFirst: false }).join() === "Claude Code (claude-sonnet-5-5)");
const claudeLimit = "You've hit your 5-hour limit · resets 1:30pm (UTC)";
check("2027-01-01: Claude limit -> Opus 5.6", def[nextAgentAfterStall(def, 0, claudeLimit)] === "Cursor CLI (claude-opus-5-6-high)");
check("2027-01-01: Opus 5.6 stall -> Astra", def[nextAgentAfterStall(def, 1, "usage limit")] === "Cursor CLI (gpt-6.3-astra-high)");
check("2027-01-01: back to Claude after the reset", agentBeforePhase(def, 1, now - 1, now) === 0);
check("2027-01-01: stay on the fallback before the reset", agentBeforePhase(def, 1, now + 60_000, now) === 1);
const banned = /composer|grok|fable/i;
check("2027-01-01: defaults have no composer, grok or fable", ![...CURSOR_FALLBACK_MODELS, CURSOR_REVIEW_MODEL_DEFAULT, ...def].some((m) => banned.test(m)));
for (const m of ["composer-2.5", "composer-2.5-fast", "grok-4.7-high", "cursor-grok-4.6-high", "claude-fable-5-2"])
  check("2027-01-01: forbidden model " + m, isForbiddenModel(m));
check("2027-01-01: fast id is forbidden without the opt-in", isForbiddenModel("gpt-6.3-astra-high-fast"));
check("2027-01-01: fast id is allowed with allowFast", !isForbiddenModel("gpt-6.3-astra-high-fast", true));
check("2027-01-01: Composer stays forbidden with allowFast", isForbiddenModel("composer-2.5-fast", true));
check("2027-01-01: allowed models are not forbidden", rule.every((m) => !isForbiddenModel(m)));
const throws = (env: Record<string, string>) => { try { cursorFallbackModels(env); return false; } catch { return true; } };
check("2027-01-01: CURSOR_MODEL=composer-2.5 throws", throws({ CURSOR_MODEL: "composer-2.5" }));
check("2027-01-01: CURSOR_MODELS with a fast id throws", throws({ CURSOR_MODELS: "gpt-6.3-astra-high-fast" }));
check("2027-01-01: fast id with CURSOR_ALLOW_FAST=1 does not throw", !throws({ CURSOR_MODELS: "gpt-6.3-astra-high-fast", CURSOR_ALLOW_FAST: "1" }));
check("2027-01-01: CURSOR_REVIEW_MODEL=grok-4.7-high throws", throws({ CURSOR_REVIEW_MODEL: "grok-4.7-high" }));
check("2027-01-01: CURSOR_MODELS override", cursorFallbackModels({ CURSOR_MODELS: "gpt-6.3-astra-high, claude-opus-5-6-high" }).join() === "gpt-6.3-astra-high,claude-opus-5-6-high");
check("2027-01-01: legacy CURSOR_MODEL allowed id goes first", cursorFallbackModels({ CURSOR_MODEL: "gpt-6.3-astra-high" })[0] === "gpt-6.3-astra-high");
check("2027-01-01: model family drops the effort", modelFamily("claude-opus-5-6-high") === "claude-opus-5-6" && modelFamily("gpt-6.3-astra-high") === "gpt-6.3-astra");
check("2027-01-01: Cursor reviewer of an Opus 5.6 author is Astra", cursorReviewModel("claude-opus-5-6-high") === "gpt-6.3-astra-high");
check("2027-01-01: Cursor reviewer of an Astra author is Opus 5.6", cursorReviewModel("gpt-6.3-astra-high") === "claude-opus-5-6-high");
check("2027-01-01: model family drops the fast suffix", modelFamily("claude-opus-5-6-high-fast") === "claude-opus-5-6" && modelFamily("gpt-6.3-astra-high-fast") === "gpt-6.3-astra");
check("2027-01-01: Cursor reviewer of a fast Opus 5.6 author is Astra", cursorReviewModel("claude-opus-5-6-high-fast") === "gpt-6.3-astra-high");
check("2027-01-01: Cursor reviewer of a fast Astra author is Opus 5.6", cursorReviewModel("gpt-6.3-astra-high-fast") === "claude-opus-5-6-high");
check("2027-01-01: fast author with a fast reviewer of the same model", cursorReviewModel("claude-opus-5-6-high-fast", "claude-opus-5-6-high-fast") === "gpt-6.3-astra-high");
check("2027-01-01: Cursor reviewer is never the author family", rule.every((m) => modelFamily(cursorReviewModel(m)) !== modelFamily(m)));

const dir = mkdtempSync(join(tmpdir(), "loop-policy-"));
const f = join(dir, "status.json");
writeStatus(f, { phase: "implementer", model: "claude-opus-5-5", agent: "Claude Code (claude-opus-5-5)", issue: 236, startedAt: "x", lastOutputAt: null, pid: 1 });
const s = JSON.parse(readFileSync(f, "utf8"));
check("status: JSON with phase, model, issue, startedAt, lastOutputAt", s.phase === "implementer" && s.model === "claude-opus-5-5" && s.issue === 236 && "lastOutputAt" in s && typeof s.updatedAt === "string");

const t0 = Date.now();
await sleepUntil(t0 + 120, 20);
check("sleepUntil: wall-clock deadline reached", Date.now() - t0 >= 120);
await sleepUntil(t0 - 1000);
check("sleepUntil: past deadline returns at once", Date.now() - t0 < 1000);

if (fails) { console.log(`\n${fails} loop-policy test(s) failed.`); process.exit(1); }
console.log("\nAll loop-policy tests passed.");
