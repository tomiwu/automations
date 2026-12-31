import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "../../..");

/** The cron expression of one job of one package, from its `package.json`. */
function cronOf(pkg: string, job: string): string {
  const manifest = JSON.parse(readFileSync(join(root, "packages", pkg, "package.json"), "utf8")) as {
    kody: { jobs: Record<string, { schedule: { type: string; expression: string } }> };
  };
  const schedule = manifest.kody.jobs[job]?.schedule;
  expect(schedule?.type).toBe("cron");
  return schedule?.expression ?? "";
}

/** The minutes and the hours of a cron expression such as `40 4,12 * * *`. */
function minuteAndHours(expression: string): { minute: number; hours: number[] } {
  const [minute = "", hours = ""] = expression.split(" ");
  return { minute: Number(minute), hours: hours.split(",").map(Number) };
}

interface JobCron {
  pkg: string;
  job: string;
  minutes: number[];
}

/** Every cron job of every package, with the minutes of the day (UTC) in which it starts. */
function allJobs(): JobCron[] {
  return readdirSync(join(root, "packages")).sort().flatMap((pkg) => {
    const file = join(root, "packages", pkg, "package.json");
    if (!existsSync(file)) return [];
    const manifest = JSON.parse(readFileSync(file, "utf8")) as { kody?: { jobs?: Record<string, { schedule?: { type: string; expression: string } }> } };
    return Object.entries(manifest.kody?.jobs ?? {}).map(([job, { schedule }]) => {
      expect(schedule?.type, `${pkg} ${job}`).toBe("cron");
      const { minute, hours } = minuteAndHours(schedule?.expression ?? "");
      return { pkg, job, minutes: hours.map((hour) => hour * 60 + minute) };
    });
  });
}

const MIN_GAP_MINUTES = 10;

describe("schedule of all jobs", () => {
  it("lists the jobs that the repository knows", () => {
    expect(allJobs().map((entry) => `${entry.pkg} ${entry.job}`)).toEqual([
      "activities-watch scheduled-check",
      "librus-watch scheduled-check",
      "librus-watch login-recovery",
      "payments-watch scheduled-check",
      "payments-watch scheduled-smoke",
    ]);
  });

  it("starts no two jobs in the same minute", () => {
    const starts = allJobs().flatMap((entry) => entry.minutes.map((minute) => ({ minute, name: `${entry.pkg} ${entry.job}` })));
    const seen = new Map<number, string>();
    const clashes = starts.filter(({ minute, name }) => seen.has(minute) || !seen.set(minute, name)).map(({ minute, name }) => `${name} at minute ${minute} with ${seen.get(minute)}`);
    expect(clashes).toEqual([]);
  });

  it(`starts every job at least ${MIN_GAP_MINUTES} minutes after the one before`, () => {
    const starts = allJobs().flatMap((entry) => entry.minutes).sort((a, b) => a - b);
    const gaps = starts.map((minute, index) => (starts[(index + 1) % starts.length] ?? minute) - minute + (index === starts.length - 1 ? 24 * 60 : 0));
    expect(Math.min(...gaps)).toBeGreaterThanOrEqual(MIN_GAP_MINUTES);
  });
});

describe("login-recovery of librus-watch", () => {
  it("runs 60 minutes after scheduled-check", () => {
    expect(cronOf("librus-watch", "login-recovery")).toBe("30 5,13 * * *");
    const check = minuteAndHours(cronOf("librus-watch", "scheduled-check"));
    const recovery = minuteAndHours(cronOf("librus-watch", "login-recovery"));
    check.hours.forEach((hour, index) => {
      expect((recovery.hours[index] ?? 0) * 60 + recovery.minute - (hour * 60 + check.minute)).toBe(60);
    });
  });
});

describe("schedule of the scheduled-check jobs", () => {
  it("keeps the cron of each job", () => {
    expect(cronOf("librus-watch", "scheduled-check")).toBe("30 4,12 * * *");
    expect(cronOf("activities-watch", "scheduled-check")).toBe("40 4,12 * * *");
    expect(cronOf("payments-watch", "scheduled-check")).toBe("0 5,13 * * *");
  });

  it("does not start librus-watch and activities-watch in the same minute", () => {
    const librus = minuteAndHours(cronOf("librus-watch", "scheduled-check"));
    const activities = minuteAndHours(cronOf("activities-watch", "scheduled-check"));
    expect(activities.hours).toEqual(librus.hours);
    expect(activities.minute).not.toBe(librus.minute);
    expect(activities.minute).toBeGreaterThan(librus.minute);
  });

  it("runs payments-watch after activities-watch in each hour pair", () => {
    const activities = minuteAndHours(cronOf("activities-watch", "scheduled-check"));
    const payments = minuteAndHours(cronOf("payments-watch", "scheduled-check"));
    activities.hours.forEach((hour, index) => {
      const start = hour * 60 + activities.minute;
      const next = (payments.hours[index] ?? 0) * 60 + payments.minute;
      expect(next).toBeGreaterThan(start);
    });
  });
});
