import type { LedgerStore } from "@automations/shared";

/** The key of the marker in the package storage. */
export const LOGIN_MARKER_KEY = "librus-login-recovery";

/** A marker older than this is not recovered: the next scheduled run is near. */
export const RECOVERY_WINDOW_MS = 3 * 60 * 60 * 1000;

/** The record of a run that could not log in to Librus. It holds times and a flag only. */
export interface LoginMarker {
  /** The ISO time at the end of the failed run. */
  failedAt: string;
  /** True after the recovery job used this marker. */
  recovered: boolean;
}

function parseMarker(stored: unknown): LoginMarker | undefined {
  try {
    const value = typeof stored === "string" ? (JSON.parse(stored) as Partial<LoginMarker> | null) : (stored as Partial<LoginMarker> | null);
    if (typeof value?.failedAt !== "string" || Number.isNaN(Date.parse(value.failedAt))) return undefined;
    return { failedAt: value.failedAt, recovered: value.recovered === true };
  } catch {
    return undefined;
  }
}

/** Reads the marker. A missing or damaged marker gives `undefined`. */
export async function readLoginMarker(store: LedgerStore): Promise<LoginMarker | undefined> {
  return parseMarker(await store.get(LOGIN_MARKER_KEY));
}

/** True when the marker is fresh (at most 3 hours old, not in the future) and no recovery used it. */
export function recoveryDue(marker: LoginMarker | undefined, now: Date): marker is LoginMarker {
  if (!marker || marker.recovered) return false;
  const age = now.getTime() - Date.parse(marker.failedAt);
  return age >= 0 && age <= RECOVERY_WINDOW_MS;
}

const writeMarker = (store: LedgerStore, marker: LoginMarker) => store.set(LOGIN_MARKER_KEY, JSON.stringify(marker));

/** What a pass learned about the Librus login, and what the pass recovers (the marker of the recovery job). */
export interface LoginOutcome {
  store: LedgerStore;
  now: Date;
  loginTimedOut: boolean;
  recoveryOf?: LoginMarker;
}

/**
 * Updates the marker at the end of a pass.
 * A scheduled run with a login timeout writes a new marker. A scheduled run without one clears the marker.
 * The recovery pass never writes a new marker, so each failed run has at most one recovery: it clears the marker
 * when it logged in, and marks it as recovered when it did not.
 */
export async function recordLoginOutcome({ store, now, loginTimedOut, recoveryOf }: LoginOutcome): Promise<void> {
  if (recoveryOf) {
    if (loginTimedOut) await writeMarker(store, { ...recoveryOf, recovered: true });
    else await store.set(LOGIN_MARKER_KEY, "");
    return;
  }
  if (loginTimedOut) await writeMarker(store, { failedAt: now.toISOString(), recovered: false });
  else if (await readLoginMarker(store)) await store.set(LOGIN_MARKER_KEY, "");
}
