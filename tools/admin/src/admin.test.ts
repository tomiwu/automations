import { createHmac } from "node:crypto";
import { decryptCredential, importCredentialKey, newCredentialKey } from "@automations/shared";
import { describe, expect, it } from "vitest";
import { parseArgs } from "./args.ts";
import { runAdmin, type AdminDeps } from "./commands.ts";
import { signWatcherKey } from "./jwt.ts";
import { createRestClient, type RestClient, type Row } from "./rest.ts";

function setup(files: Record<string, string> = {}, env: Record<string, string> = {}, typed = "typed value") {
  const calls: string[] = [];
  const out: string[] = [];
  const store: Record<string, Row[]> = {};
  const rest: RestClient = {
    insert: async (table, rows) => {
      calls.push(`insert ${table}`);
      const made = rows.map((row, i) => ({ id: `${table}-${i + 1}`, ...row }));
      store[table] = [...(store[table] ?? []), ...made];
      return made;
    },
    select: async (table, query) => {
      calls.push(`select ${table} ${query}`);
      return store[table] ?? [];
    },
    update: async (table, query, patch) => {
      calls.push(`update ${table} ${query}`);
      return query === "id=eq.missing" ? [] : [{ ...patch }];
    },
    upsert: async (table, rows) => {
      calls.push(`upsert ${table}`);
      const keyOf = (row: Row) => `${String(row.family_id)}:${String(row.name)}`;
      const kept = (store[table] ?? []).filter((old) => !rows.some((row) => keyOf(row) === keyOf(old)));
      store[table] = [...kept, ...rows];
      return [...rows];
    },
  };
  const deps: AdminDeps = {
    rest: () => rest,
    env,
    readFile: async (path) => files[path] ?? "",
    now: () => 1_700_000_000_000,
    print: (line) => out.push(line),
    readSecret: async () => typed,
    readStdin: async () => `${typed}-from-stdin\n`,
  };
  return { deps, calls, out, store };
}

describe("parseArgs", () => {
  it("splits flags and positional values", () => {
    expect(parseArgs(["file.json", "--name", "A B", "--has-librus"])).toEqual({
      positional: ["file.json"],
      flags: { name: "A B", "has-librus": "true" },
    });
  });
});

describe("commands", () => {
  it("adds a family", async () => {
    const { deps, store, out } = setup();
    await runAdmin(["add-family", "--name", "Example Family", "--language", "pl"], deps);
    expect(store.families?.[0]).toMatchObject({ name: "Example Family", timezone: "UTC", default_language: "pl" });
    expect(out).toEqual(["Added to families: families-1"]);
  });

  it("rejects an unknown language", async () => {
    await expect(runAdmin(["add-family", "--name", "X", "--language", "de"], setup().deps)).rejects.toThrow("--language");
  });

  it("adds a child", async () => {
    const { deps, store } = setup();
    await runAdmin(["add-child", "--family", "f1", "--name", "Child One", "--has-librus", "--calendar-id", "cal1"], deps);
    expect(store.children?.[0]).toMatchObject({ family_id: "f1", name: "Child One", has_librus: true, calendar_id: "cal1" });
  });

  it("adds an account and prints the secret names", async () => {
    const { deps, store, out } = setup();
    await runAdmin(
      ["add-account", "--family", "f1", "--child", "c1", "--service", "mondo", "--login-secret", "CHILD1_MONDO_LOGIN", "--password-secret", "CHILD1_MONDO_PASSWORD"],
      deps,
    );
    expect(store.accounts?.[0]).toMatchObject({ service: "mondo", login_secret: "CHILD1_MONDO_LOGIN", origin: null });
    expect(out.slice(1)).toEqual([
      "Set the two credentials of this Account (encrypted on this computer):",
      "  admin set-credential --family <family id> --name CHILD1_MONDO_LOGIN",
      "  admin set-credential --family <family id> --name CHILD1_MONDO_PASSWORD",
    ]);
  });

  it("refuses a secret value in place of a name", async () => {
    const { deps, calls } = setup();
    await expect(
      runAdmin(["add-account", "--family", "f", "--child", "c", "--service", "librus", "--login-secret", "me@example.com", "--password-secret", "P_X"], deps),
    ).rejects.toThrow("secret NAME");
    expect(calls).toEqual([]);
  });

  it("refuses an unknown service", async () => {
    const args = ["add-account", "--family", "f", "--child", "c", "--service", "other", "--login-secret", "A_B", "--password-secret", "C_D"];
    await expect(runAdmin(args, setup().deps)).rejects.toThrow("--service");
  });

  it("adds an activity", async () => {
    const { deps, store } = setup();
    await runAdmin(["add-activity", "--family", "f", "--child", "c", "--name", "Chess", "--weekday", "2", "--start", "15:00", "--end", "16:00"], deps);
    expect(store.activities?.[0]).toMatchObject({ name: "Chess", weekday: 2, account_id: null, place: null });
  });

  it("stores Sunday as weekday 7 and refuses weekday 0", async () => {
    const base = ["add-activity", "--family", "f", "--child", "c", "--name", "Chess", "--start", "15:00", "--end", "16:00"];
    const { deps, store } = setup();
    await runAdmin([...base, "--weekday", "7"], deps);
    expect(store.activities?.[0]).toMatchObject({ weekday: 7 });
    await expect(runAdmin([...base, "--weekday", "0"], setup().deps)).rejects.toThrow("--weekday");
  });

  it("refuses a bad weekday", async () => {
    const args = ["add-activity", "--family", "f", "--child", "c", "--name", "Chess", "--weekday", "9", "--start", "15:00", "--end", "16:00"];
    await expect(runAdmin(args, setup().deps)).rejects.toThrow("--weekday");
  });

  it("adds a Recipient with Children", async () => {
    const { deps, store } = setup();
    await runAdmin(["add-recipient", "--family", "f", "--chat-id", "1000001", "--language", "en", "--children", "c1,c2"], deps);
    expect(store.recipients?.[0]).toMatchObject({ telegram_chat_id: "1000001", child_ids: ["c1", "c2"] });
  });

  it("adds a Recipient without Children", async () => {
    const { deps, store } = setup();
    await runAdmin(["add-recipient", "--family", "f", "--chat-id", "1000001", "--language", "pl"], deps);
    expect(store.recipients?.[0]).toMatchObject({ child_ids: [] });
  });

  it("lists all tables, filtered by Family", async () => {
    const { deps, calls, out } = setup();
    await runAdmin(["list", "--family", "f1"], deps);
    expect(calls).toContain("select children select=*&family_id=eq.f1");
    expect(calls).toContain("select families select=*");
    expect(out).toContain("recipients: 0");
  });

  it("lists rows", async () => {
    const { deps, out } = setup();
    await runAdmin(["add-family", "--name", "Example Family"], deps);
    await runAdmin(["list"], deps);
    expect(out.some((line) => line.startsWith("  {") && line.includes("Example Family"))).toBe(true);
  });

  it("disables an Account", async () => {
    const { deps, calls, out } = setup();
    await runAdmin(["disable-account", "--id", "a1"], deps);
    expect(calls).toEqual(["update accounts id=eq.a1"]);
    expect(out).toEqual(["Disabled Account a1"]);
  });

  it("fails when the Account is missing", async () => {
    await expect(runAdmin(["disable-account", "--id", "missing"], setup().deps)).rejects.toThrow("No Account");
  });

  it("fails when an option is missing", async () => {
    await expect(runAdmin(["disable-account"], setup().deps)).rejects.toThrow("Missing option --id");
  });

  it("fails on an unknown command", async () => {
    await expect(runAdmin(["nope"], setup().deps)).rejects.toThrow("Usage");
    await expect(runAdmin([], setup().deps)).rejects.toThrow("Usage");
  });
});

describe("import-seed", () => {
  const seed = JSON.stringify({
    families: [{ id: "f1", name: "Example Family" }],
    children: [{ id: "c1", family_id: "f1", name: "Child One" }],
    accounts: [{ id: "a1", family_id: "f1", child_id: "c1", service: "librus", login_secret: "CHILD1_LIBRUS_LOGIN", password_secret: "CHILD1_LIBRUS_PASSWORD" }],
  });

  it("imports the tables in order", async () => {
    const { deps, calls, out } = setup({ "seed.json": seed });
    await runAdmin(["import-seed", "seed.json"], deps);
    expect(calls).toEqual(["insert families", "insert children", "insert accounts"]);
    expect(out).toContain("recipients: 0 imported");
  });

  it("needs a file", async () => {
    await expect(runAdmin(["import-seed"], setup().deps)).rejects.toThrow("Usage");
  });

  it("refuses a secret value in the seed and writes nothing", async () => {
    const bad = JSON.stringify({
      families: [{ id: "f1", name: "X" }],
      accounts: [{ login_secret: "someone@example.com", password_secret: "A_B" }],
    });
    const { deps, calls } = setup({ "bad.json": bad });
    await expect(runAdmin(["import-seed", "bad.json"], deps)).rejects.toThrow("secret NAME");
    expect(calls).toEqual([]);
  });
});

describe("make-watcher-key", () => {
  it("signs a JWT for the watcher role", async () => {
    const { deps, out } = setup({}, { SUPABASE_JWT_SECRET: "test-secret" });
    await runAdmin(["make-watcher-key"], deps);
    const token = out[1] ?? "";
    expect(token).toBe(signWatcherKey("test-secret", 1_700_000_000));
    const [header, payload, signature] = token.split(".");
    expect(JSON.parse(Buffer.from(payload ?? "", "base64url").toString())).toMatchObject({ role: "automations_watcher", iat: 1_700_000_000 });
    expect(JSON.parse(Buffer.from(header ?? "", "base64url").toString())).toEqual({ alg: "HS256", typ: "JWT" });
    expect(signature).toBe(createHmac("sha256", "test-secret").update(`${header}.${payload}`).digest("base64url"));
  });

  it("needs the JWT secret", async () => {
    await expect(runAdmin(["make-watcher-key"], setup().deps)).rejects.toThrow("SUPABASE_JWT_SECRET");
  });
});

describe("createRestClient", () => {
  function fake(status = 200) {
    const requests: { url: string; init: RequestInit }[] = [];
    const fetcher = (async (url: string, init: RequestInit) => {
      requests.push({ url, init });
      return new Response(status === 200 ? JSON.stringify([{ id: "1" }]) : "boom", { status });
    }) as unknown as typeof fetch;
    return { requests, client: createRestClient({ url: "https://example.test/", key: "service-key", fetch: fetcher }) };
  }

  it("sends the key and the rows", async () => {
    const { client, requests } = fake();
    expect(await client.insert("families", [{ name: "A" }])).toEqual([{ id: "1" }]);
    await client.select("children");
    await client.update("accounts", "id=eq.1", { enabled: false });
    expect(requests.map((r) => `${r.init.method} ${r.url}`)).toEqual([
      "POST https://example.test/rest/v1/families",
      "GET https://example.test/rest/v1/children?select=*",
      "PATCH https://example.test/rest/v1/accounts?id=eq.1",
    ]);
    expect(requests[0]?.init.body).toBe('[{"name":"A"}]');
    expect((requests[0]?.init.headers as Record<string, string>).authorization).toBe("Bearer service-key");
  });

  it("throws on an error status", async () => {
    await expect(fake(500).client.select("children")).rejects.toThrow("GET children failed: 500 boom");
  });
});

describe("credentials", () => {
  const key = newCredentialKey();

  it("makes a new key", async () => {
    const { deps, out } = setup();
    await runAdmin(["new-credential-key"], deps);
    expect(out[1]).toMatch(/^[A-Za-z0-9+/]{43}=$/);
  });

  it("encrypts a typed value and never prints it", async () => {
    const { deps, store, out } = setup({}, { CREDENTIAL_KEY: key });
    await runAdmin(["set-credential", "--family", "f1", "--name", "CHILD1_LIBRUS_LOGIN"], deps);
    const row = store.credentials?.[0];
    expect(row).toMatchObject({ family_id: "f1", name: "CHILD1_LIBRUS_LOGIN" });
    expect(String(row?.ciphertext)).not.toContain("typed value");
    await expect(decryptCredential(await importCredentialKey(key), "f1", "CHILD1_LIBRUS_LOGIN", String(row?.ciphertext))).resolves.toBe("typed value");
    expect(out.join("\n")).not.toContain("typed value");
  });

  it("reads the value from stdin with --stdin and drops one trailing newline", async () => {
    const { deps, store } = setup({}, { CREDENTIAL_KEY: key });
    await runAdmin(["set-credential", "--family", "f1", "--name", "X", "--stdin"], deps);
    const sealed = String(store.credentials?.[0]?.ciphertext);
    await expect(decryptCredential(await importCredentialKey(key), "f1", "X", sealed)).resolves.toBe("typed value-from-stdin");
  });

  it("verify-credential prints only match or no match", async () => {
    const { deps, out } = setup({}, { CREDENTIAL_KEY: key });
    await runAdmin(["set-credential", "--family", "f1", "--name", "X", "--stdin"], deps);
    out.length = 0;
    await runAdmin(["verify-credential", "--family", "f1", "--name", "X"], deps);
    expect(out).toEqual(["X: match"]);
    const other = setup({}, { CREDENTIAL_KEY: key }, "other");
    await runAdmin(["set-credential", "--family", "f1", "--name", "X", "--stdin"], other.deps);
    other.out.length = 0;
    const wrong = { ...other.deps, readStdin: async () => "different" };
    await runAdmin(["verify-credential", "--family", "f1", "--name", "X"], wrong);
    expect(other.out).toEqual(["X: no match"]);
    expect(other.out.join("\n")).not.toContain("different");
  });

  it("verify-credential says when the key does not decrypt the row or the row is missing", async () => {
    const { deps, out } = setup({}, { CREDENTIAL_KEY: key });
    await runAdmin(["set-credential", "--family", "f1", "--name", "X", "--stdin"], deps);
    out.length = 0;
    const otherKey = { ...deps, env: { CREDENTIAL_KEY: newCredentialKey() } };
    await runAdmin(["verify-credential", "--family", "f1", "--name", "X"], otherKey);
    expect(out).toEqual(["X: does not decrypt with this CREDENTIAL_KEY"]);
    const empty = setup({}, { CREDENTIAL_KEY: key });
    await runAdmin(["verify-credential", "--family", "f1", "--name", "X"], empty.deps);
    expect(empty.out).toEqual(["X: not stored"]);
  });

  it("needs the key, a valid name and a value", async () => {
    await expect(runAdmin(["set-credential", "--family", "f", "--name", "N"], setup().deps)).rejects.toThrow("CREDENTIAL_KEY");
    await expect(runAdmin(["set-credential", "--family", "f", "--name", "a b"], setup({}, { CREDENTIAL_KEY: key }).deps)).rejects.toThrow();
    await expect(runAdmin(["set-credential", "--family", "f", "--name", "N"], setup({}, { CREDENTIAL_KEY: key }, "").deps)).rejects.toThrow("empty");
  });

  it("lists names only and rotates the key", async () => {
    const next = newCredentialKey();
    const { deps, store, out } = setup({}, { CREDENTIAL_KEY: key, NEW_CREDENTIAL_KEY: next });
    await runAdmin(["set-credential", "--family", "f1", "--name", "A"], deps);
    await runAdmin(["list-credentials", "--family", "f1"], deps);
    expect(out.some((line) => line.startsWith("A  "))).toBe(true);
    await runAdmin(["rotate-credential-key", "--family", "f1"], deps);
    const row = store.credentials?.[0];
    await expect(decryptCredential(await importCredentialKey(next), "f1", "A", String(row?.ciphertext))).resolves.toBe("typed value");
    expect(out.at(-1)).toContain("Re-encrypted 1 credentials");
  });

  it("rotates nothing when there are no credentials", async () => {
    const { deps, out } = setup({}, { CREDENTIAL_KEY: key, NEW_CREDENTIAL_KEY: newCredentialKey() });
    await runAdmin(["rotate-credential-key", "--family", "f1"], deps);
    expect(out.at(-1)).toContain("Re-encrypted 0");
  });
});

describe("set-fee and list-fees", () => {
  const NRB = "61109010140000071219812874";
  const base = [
    "set-fee", "--family", "f1", "--child", "c1", "--organizer", "Example Club", "--recipient-name", "Example Club Ltd",
    "--nip", "5260001246", "--account", NRB, "--title", "Fee Child One", "--due-day", "15", "--amounts", "2026-09=15000,2026-10=15000",
  ];

  it("adds a Fee with defaults", async () => {
    const { deps, store } = setup();
    await runAdmin(base, deps);
    expect(store.fees?.[0]).toMatchObject({
      family_id: "f1", child_id: "c1", nip: "5260001246", account: NRB, due_day: 15, notify_day: 10, reminder_day: 14,
      amounts: { "2026-09": 15000, "2026-10": 15000 }, source_url: null, account_id: null, payer_id: null, exact_title: false,
    });
  });

  it("stores the payer ID for the QR title", async () => {
    const { deps, store } = setup();
    await runAdmin([...base, "--payer-id", "AB12CD34/2026"], deps);
    expect(store.fees?.[0]).toMatchObject({ payer_id: "AB12CD34/2026" });
  });

  it("stores exact_title true only with --exact-title", async () => {
    const { deps, store } = setup();
    await runAdmin([...base, "--exact-title"], deps);
    expect(store.fees?.[0]).toMatchObject({ exact_title: true });
  });

  it("stores exact_title false for --exact-title false", async () => {
    const { deps, store } = setup();
    await runAdmin([...base, "--exact-title", "false"], deps);
    expect(store.fees?.[0]).toMatchObject({ exact_title: false });
  });

  it("rejects a bad --exact-title value", async () => {
    const { deps, calls } = setup();
    await expect(runAdmin([...base, "--exact-title", "maybe"], deps)).rejects.toThrow("exact-title");
    expect(calls).toEqual([]);
  });

  it("accepts an account with spaces and no NIP", async () => {
    const { deps, store } = setup();
    const args = base.filter((arg) => arg !== "--nip" && arg !== "5260001246").map((arg) => (arg === NRB ? "61 1090 1014 0000 0712 1981 2874" : arg));
    await runAdmin(args, deps);
    expect(store.fees?.[0]).toMatchObject({ nip: null, account: NRB });
  });

  const withOption = (name: string, value: string) => [...base.filter((arg, i) => arg !== `--${name}` && base[i - 1] !== `--${name}`), `--${name}`, value];

  it.each([
    ["account", "61109010140000071219812875", "NRB"],
    ["account", "123", "NRB"],
    ["nip", "5260001247", "NIP"],
    ["due-day", "29", "due-day"],
    ["notify-day", "15", "notify-day"],
    ["amounts", "2026-9=100", "amounts"],
    ["amounts", "2026-09=0", "amounts"],
    ["amounts", "2026-09=1.5", "amounts"],
    ["payer-id", "", "payer-id"],
    ["payer-id", "A".repeat(33), "payer-id"],
  ])("rejects bad --%s %s", async (name, value, message) => {
    const { deps, calls } = setup();
    await expect(runAdmin(withOption(name, value), deps)).rejects.toThrow(message);
    expect(calls).toEqual([]);
  });

  it("lists Fees without the secrets of other tables", async () => {
    const { deps, out, calls } = setup();
    await runAdmin(base, deps);
    await runAdmin(["list-fees", "--family", "f1"], deps);
    expect(calls.at(-1)).toBe("select fees select=*&family_id=eq.f1&order=organizer");
    expect(out.at(-2)).toBe("fees: 1");
    expect(out.at(-1)).toContain("Example Club");
  });
});

describe("payments-consistency", () => {
  const stream = "payment:c1:f1:2026-12";
  const payment = {
    id: "p1",
    fee_id: "f1",
    month: "2026-12",
    status: "pending",
    amount: 15050,
    amount_source: "config",
    notified_at: "2026-12-10T08:00:00+00:00",
    reminded_at: null,
  };
  const payload = { status: "pending", amount: 15050, amountSource: "config", notifiedAt: "2026-12-10T08:00:00.000Z", remindedAt: null };

  function seeded(heads: Row[]) {
    const run = setup();
    run.store.fees = [{ id: "f1", child_id: "c1" }];
    run.store.payments = [payment, { ...payment, id: "p9", fee_id: "unknown" }];
    run.store.journal_heads = heads;
    return run;
  }

  it("only reads, and prints the counts when the Journal and the table match", async () => {
    const { deps, calls, out } = seeded([{ stream, payload }]);
    await runAdmin(["payments-consistency", "--family", "f 1"], deps);
    expect(calls.every((call) => call.startsWith("select "))).toBe(true);
    expect(calls[2]).toContain("kind=eq.payment&family_id=eq.f%201");
    expect(out).toEqual(["Payments: 2, Journal heads: 1, differences: 0"]);
  });

  it("prints each difference without values and fails", async () => {
    const { deps, out } = seeded([{ stream, payload: { ...payload, status: "paid" } }, { stream: "payment:c1:f1:2026-11", payload: null }]);
    await expect(runAdmin(["payments-consistency", "--family", "f1"], deps)).rejects.toThrow("2 difference(s)");
    expect(out).toEqual([
      "Payments: 2, Journal heads: 2, differences: 2",
      `mismatch  ${stream}  p1  status`,
      "missing_row  payment:c1:f1:2026-11  -",
    ]);
    expect(out.join("\n")).not.toContain("15050");
  });

  it("filters one month with --month", async () => {
    const { deps, out } = seeded([{ stream, payload }]);
    await runAdmin(["payments-consistency", "--family", "f1", "--month", "2026-12"], deps);
    expect(out[0]).toBe("Month 2026-12: table 1, Journal 1, differences: 0");
  });
});

describe("add-day-off and remove-day-off", () => {
  const child = "c1";
  const message = `item:messages:${child}:m1`;
  const manual = `item:manualDaysOff:${child}:2026-11-12`;
  const args = ["add-day-off", "--child", child, "--from", "2026-11-12", "--to", "2026-11-13", "--reason", "day off (message)", "--source-stream", message];

  function journal() {
    const run = setup();
    run.store.children = [{ id: child, family_id: "f1" }];
    const heads = new Map<string, Row>([[message, { stream: message, seq: 1, content_hash: "m" }]]);
    const events: Row[] = [];
    const rest = run.deps.rest();
    const wrapped: RestClient = {
      ...rest,
      select: async (table, query = "") => {
        if (table === "children") return query.includes(`id=eq.${child}`) ? rest.select(table, query) : [];
        if (table !== "journal_heads") return rest.select(table, query);
        const stream = decodeURIComponent(/stream=eq\.([^&]+)/.exec(query)?.[1] ?? "");
        const head = heads.get(stream);
        return head === undefined ? [] : [head];
      },
      insert: async (table, rows) => {
        for (const row of rows) {
          events.push(row);
          heads.set(String(row.stream), row);
        }
        return rest.insert(table, rows);
      },
    };
    return { ...run, deps: { ...run.deps, rest: () => wrapped }, events };
  }

  it("appends one ItemRecorded dayOff event with the expected stream and payload", async () => {
    const { deps, events, out } = journal();
    await runAdmin(args, deps);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      family_id: "f1", child_id: child, stream: manual, seq: 1, kind: "dayOff", day: "2026-11-12", event_type: "ItemRecorded", source: "admin",
      payload: { date: "2026-11-12", sourceId: "2026-11-12", sourceStream: message, title: "Dzień wolny", text: "2026-11-12 - 2026-11-13\nday off (message)", scope: `manualDaysOff:${child}` },
    });
    expect(out).toEqual([`Added day off: ${manual} (seq 1)`]);
  });

  it("writes nothing on a second run with the same content", async () => {
    const { deps, events, out } = journal();
    await runAdmin(args, deps);
    await runAdmin(args, deps);
    expect(events).toHaveLength(1);
    expect(out.at(-1)).toBe("No change: the Journal head has this content already");
  });

  it("writes nothing for a missing source stream or a bad date", async () => {
    const { deps, events } = journal();
    await expect(runAdmin(args.map((a) => (a === message ? "item:messages:c1:none" : a)), deps)).rejects.toThrow("No stream item:messages:c1:none");
    await expect(runAdmin(args.map((a) => (a === "2026-11-13" ? "2026-02-30" : a)), deps)).rejects.toThrow("--to must be a real date");
    await expect(runAdmin(args.map((a) => (a === "2026-11-12" ? "12.11.2026" : a)), deps)).rejects.toThrow("--from must be a real date");
    await expect(runAdmin([...args.slice(0, 6), "2026-11-01", ...args.slice(7)], deps)).rejects.toThrow("--to must not be before --from");
    await expect(runAdmin(args.map((a) => (a === child ? "other" : a)), deps)).rejects.toThrow("No Child");
    expect(events).toEqual([]);
  });

  it("--dry-run prints the event and writes nothing", async () => {
    const { deps, events, out } = journal();
    await runAdmin([...args, "--dry-run"], deps);
    expect(events).toEqual([]);
    expect(out[0]).toContain(`Dry run, nothing written: {"family_id":"f1"`);
    expect(out[0]).toContain(manual);
  });

  it("remove-day-off appends an ItemChanged event with withdrawn true and deletes nothing", async () => {
    const { deps, events, calls } = journal();
    await runAdmin(args, deps);
    await runAdmin(["remove-day-off", "--child", child, "--from", "2026-11-12"], deps);
    expect(events).toHaveLength(2);
    expect(events[1]).toMatchObject({ stream: manual, seq: 2, event_type: "ItemChanged", payload: { ...(events[0]?.payload as object), withdrawn: true } });
    expect(calls.some((call) => call.startsWith("update") || call.startsWith("delete"))).toBe(false);
    await runAdmin(["remove-day-off", "--child", child, "--from", "2026-11-12"], deps);
    expect(events).toHaveLength(2);
    await expect(runAdmin(["remove-day-off", "--child", child, "--from", "2026-11-20"], deps)).rejects.toThrow("No manual day off");
  });

  it("add-day-off after a withdrawal adds the day off again", async () => {
    const { deps, events } = journal();
    await runAdmin(args, deps);
    await runAdmin(["remove-day-off", "--child", child, "--from", "2026-11-12"], deps);
    await runAdmin(args, deps);
    expect(events.map((e) => e.seq)).toEqual([1, 2, 3]);
    expect(events[2]?.payload).not.toHaveProperty("withdrawn");
  });
});
