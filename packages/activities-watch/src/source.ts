import type { Runtime } from "@automations/shared";
import { createActiveNowSource, type ActiveNowOptions } from "./activenow-source.ts";
import { createEduskySource } from "./edusky-source.ts";
import { createMondoSource } from "./mondo-source.ts";
import type { OrganizerRun } from "./organizer-run.ts";
import type { ActivityTarget, SessionSource } from "./targets.ts";

export type CreateSource = (target: ActivityTarget, timezone: string) => SessionSource;

export function createSource(runtime: Runtime, activeNow: ActiveNowOptions = {}, organizers?: OrganizerRun): CreateSource {
  return (target, timezone) => {
    switch (target.account.service) {
      case "activenow":
        return createActiveNowSource(runtime, target, timezone, activeNow);
      case "mondo":
        return createMondoSource(runtime, target, timezone, organizers);
      default:
        return createEduskySource(runtime, target, timezone, organizers);
    }
  };
}
