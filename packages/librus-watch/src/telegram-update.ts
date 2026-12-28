/** The parts of a Telegram update that the router reads. */
export interface TelegramUpdate {
  update_id: number;
  callback_query?: { id: string; data?: string };
  [field: string]: unknown;
}

export interface UpdateHandlers {
  /** Handles `pay:` callbacks. The handler lives in `payments-watch`. */
  payment(update: TelegramUpdate): Promise<void>;
  /** Handles all other updates, as before. */
  other(update: TelegramUpdate): Promise<void>;
}

/**
 * The routing table: the prefix of the `callback_data` of a button, and the handler that gets the press.
 * A new button prefix must be added here. `tools/dev-checks/src/telegram-webhooks.test.ts` fails when a package
 * sends a `callback_data` prefix that is not in this table.
 */
export const CALLBACK_ROUTES = { "pay:": "payment" } as const satisfies Record<string, keyof UpdateHandlers>;

function routeOf(update: TelegramUpdate): keyof UpdateHandlers {
  const data = update.callback_query?.data ?? "";
  const route = Object.entries(CALLBACK_ROUTES).find(([prefix]) => data.startsWith(prefix));
  return route ? route[1] : "other";
}

/** Sends a callback with a known prefix to its handler. Other updates go to the existing handler. */
export async function routeTelegramUpdate(update: TelegramUpdate, handlers: UpdateHandlers): Promise<void> {
  await handlers[routeOf(update)](update);
}
