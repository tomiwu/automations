import type { CounterStore } from "./organizer-cancel.ts";

export const OUTCOMES_KEY = "scheduled-check-outcomes";
const MAX_OUTCOMES = 10;

export interface ScheduledOutcome {
  at: string;
  ok: boolean;
}

function parseOutcomes(raw: unknown): ScheduledOutcome[] {
  if (typeof raw !== "string" || raw === "") return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((row): row is ScheduledOutcome => {
      return typeof row === "object" && row !== null && typeof (row as ScheduledOutcome).at === "string" && typeof (row as ScheduledOutcome).ok === "boolean";
    });
  } catch {
    return [];
  }
}

export async function readScheduledOutcomes(store: CounterStore): Promise<ScheduledOutcome[]> {
  return parseOutcomes(await store.get(OUTCOMES_KEY));
}

/** Records one `scheduled-check` result. It keeps the last ten entries. */
export async function pushScheduledOutcome(store: CounterStore, ok: boolean, now: Date): Promise<void> {
  const list = await readScheduledOutcomes(store);
  list.push({ at: now.toISOString(), ok });
  while (list.length > MAX_OUTCOMES) list.shift();
  await store.set(OUTCOMES_KEY, JSON.stringify(list));
}

/** The number of failed runs at the end of the list, with no successful run after them. */
export function consecutiveScheduledFailures(outcomes: readonly ScheduledOutcome[]): number {
  let count = 0;
  for (let i = outcomes.length - 1; i >= 0; i--) {
    if (!outcomes[i]!.ok) count++;
    else break;
  }
  return count;
}