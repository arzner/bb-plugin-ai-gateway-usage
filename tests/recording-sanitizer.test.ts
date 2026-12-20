import { afterEach, describe, expect, it } from "vitest";
import type { z } from "zod";

import {
  omniRouteQuotaResponseSchema,
  omniRouteStatusResponseSchema,
} from "../src/adapters/omniroute-schemas.js";
// @ts-expect-error -- plain ESM tool without type declarations
import { KEYS, ROUTES } from "../tools/livecheck-scenarios.mjs";
// @ts-expect-error -- plain ESM tool without type declarations
import { loadFixture, startMockOmniRoute } from "../tools/mock-omniroute.mjs";
import {
  createAliasTable,
  DIMENSION_FIELDS,
  QUOTA_SCHEMA,
  recordingSchema,
  sanitizeRecording,
  STATUS_SCHEMA,
  // @ts-expect-error -- plain ESM tool without type declarations
} from "../tools/recording-sanitizer.mjs";
import {
  readThroughFakeHost,
  replayDifferences,
  replayRecordings,
  // @ts-expect-error -- plain ESM tool without type declarations
} from "../tools/replay-recording.mjs";

type Spec = { kind: string; fields?: Record<string, Spec>; item?: Spec; required?: Set<string> };

function unwrap(schema: z.ZodType): { optional: boolean; inner: z.ZodType } {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let def = (schema as any)._zod.def;
  let optional = false;
  let inner = schema;
  while (["optional", "nullable", "default", "pipe"].includes(def.type)) {
    if (def.type === "optional" || def.type === "default") optional = true;
    inner = def.type === "pipe" ? def.in : def.innerType;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    def = (inner as any)._zod.def;
  }
  return { optional, inner };
}

/** Field tree of a zod schema: `name` or `name?` per field, recursing. */
function zodTree(schema: z.ZodType): unknown {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const def = (unwrap(schema).inner as any)._zod.def;
  switch (def.type) {
    case "array":
      return { array: zodTree(def.element) };
    case "record":
      return { windows: zodTree(def.valueType) };
    case "object":
      return Object.fromEntries(
        Object.entries(def.shape as Record<string, z.ZodType>).map(([k, v]) => [
          unwrap(v).optional ? `${k}?` : k,
          zodTree(v),
        ]),
      );
    default:
      return "leaf";
  }
}

/** The same tree for a recorder schema. */
function specTree(spec: Spec): unknown {
  switch (spec.kind) {
    case "object":
      return Object.fromEntries(
        Object.entries(spec.fields!).map(([k, v]) => [spec.required!.has(k) ? k : `${k}?`, specTree(v)]),
      );
    case "array":
      return { array: specTree(spec.item!) };
    case "windows":
      return { windows: specTree(spec.item!) };
    case "dimension":
      return specTree(DIMENSION_FIELDS);
    default:
      return "leaf";
  }
}

const NOW_MS = Date.parse("2026-12-17T22:00:00.000Z");
const KEY = "sk-recorder-test-key-1234";
const sanitize = (value: unknown, options: Record<string, unknown> = {}) =>
  sanitizeRecording(value, { secrets: [KEY], ...options });

describe("recording schemas mirror the adapter's", () => {
  it("list exactly the fields, and the required ones, of src/adapters/omniroute-schemas.ts", () => {
    expect(specTree(STATUS_SCHEMA)).toEqual(zodTree(omniRouteStatusResponseSchema));
    expect(specTree(QUOTA_SCHEMA)).toEqual(zodTree(omniRouteQuotaResponseSchema));
    expect(recordingSchema("/v1/me/status")).toBe(STATUS_SCHEMA);
    expect(recordingSchema("/v1/me/quota/claude")).toBe(QUOTA_SCHEMA);
    expect(recordingSchema("/v1/me/usage")).toBeNull();
  });
});

describe("sanitizeRecording", () => {
  it("drops unknown fields and aliases identifiers", () => {
    const status = loadFixture("codex-status.json", NOW_MS);
    status.generatedAt = "2026-12-17T21:59:00.000Z";
    status.apiKey = { id: "4711", name: "acme-prod-codex" };
    status.accountQuotas[0].label = "ja***@acme.example";
    status.accountQuotas[0].connectionId = " conn-acme ";
    status.limits[0].id = "limit-acme-42";
    status.limits[0].internalNote = "acme cost center 42";
    const out = sanitize(status);
    expect(out.generatedAt).toBeUndefined();
    expect(out.limits[0].internalNote).toBeUndefined();
    expect(out.apiKey).toEqual({ id: "key-x1", name: "key-x2" });
    expect(out.accountQuotas[0].label).toBe("account-x1");
    expect(out.accountQuotas[0].connectionId).toBe("conn-x1");
    expect(out.limits[0].id).toBe("limit-x1");
    expect(JSON.stringify(out)).not.toMatch(/acme|4711/u);
  });

  it("keeps public values the way the adapter compares them, and aliases customer plans", () => {
    const status = loadFixture("codex-status.json", NOW_MS);
    status.accountQuotas[0].provider = " Codex ";
    status.limits[0].metric = "USD";
    status.accountQuotas[0].plan = "Acme Gold 2026";
    status.accountQuotas[0].reason = "upstream: acme team 7";
    const out = sanitize(status);
    expect(out.accountQuotas[0].provider).toBe("codex");
    expect(out.limits[0].metric).toBe("usd");
    expect(out.accountQuotas[0].plan).toBe("plan-x1");
    expect(out.accountQuotas[0].reason).toBe("reason-x1");
    expect(sanitize({ accountQuotas: [{ provider: "claude", plan: "default_claude_max_20x" }] }).accountQuotas[0].plan).toBe(
      "default_claude_max_20x",
    );
  });

  it("re-serializes timestamps and drops invalid ones", () => {
    const out = sanitize({
      limits: [
        { metric: "usd", window: "daily", limit: 1, used: 0, resetAt: "2099-01-01T00:00:00.123471108392651Z" },
        { metric: "usd", window: "weekly", limit: 1, used: 0, resetAt: "2099-99-99T99:99:99.31415926Z" },
        { metric: "usd", window: "monthly", limit: 1, used: 0, resetAt: "9999-12-31T23:59:59.999Z" },
      ],
    });
    expect(out.limits[0].resetAt).toBe("2099-01-01T00:00:00.123Z");
    expect(out.limits[1].resetAt).toBeUndefined();
    expect(out.limits[2].resetAt).toBe("9999-12-31T23:59:59.999Z");
  });

  it.each([
    ["an unlisted model version", { "claude-sonnet-0-7": { usedPercentage: 1 } }],
    ["an unlisted model window name", { "weekly gpt-0.7-codex (7d)": { usedPercentage: 1 } }],
    ["a private window name", { "weekly private-17 (7d)": { usedPercentage: 1 } }],
  ])("refuses %s, naming the path but not the value", (_name, quotas) => {
    const status = { accountQuotas: [{ provider: "claude", quotas }] };
    expect(() => sanitize(status)).toThrow("unlisted window name at accountQuotas[0].quotas.<window name>");
    try {
      sanitize(status);
    } catch (error) {
      expect(String(error)).not.toMatch(/0-7|0\.7|private/u);
    }
  });

  it("refuses unlisted enum values and missing required fields", () => {
    expect(() => sanitize({ limits: [{ metric: "acme", window: "daily", limit: 1, used: 0 }] })).toThrow(
      "unlisted value at limits[0].metric",
    );
    expect(() => sanitize({ accountQuotas: [{ provider: "acme-proxy" }] })).toThrow(
      "unlisted value at accountQuotas[0].provider",
    );
    // Responses the plugin's own schema rejects are refused before sanitizing.
    expect(() => sanitize({ limits: [{ metric: "usd", window: "daily", used: 0 }] })).toThrow(
      "response does not match the plugin's schema",
    );
    expect(() => sanitize({ success: true }, { schema: QUOTA_SCHEMA })).toThrow(
      "response does not match the plugin's schema",
    );
    expect(() => sanitize("not an object")).toThrow("response does not match the plugin's schema");
  });

  it("aliases model window ids and dimension names but keeps the share period", () => {
    const quota = {
      pools: [
        {
          weight: 50,
          accounts: [
            {
              connectionId: "opus",
              modelWindows: { windows: [{ id: "opus", label: "weekly opus (7d)", usedPercent: 3 }] },
              dimensions: [
                { name: "session (5h)", unit: "percent", yourShare: { status: "active", fairShare: 50, consumed: 5 } },
                { id: "acme-weekly-dim", window: "7d", unit: "percent" },
              ],
            },
          ],
        },
      ],
    };
    const out = sanitize(quota, { schema: QUOTA_SCHEMA });
    const account = out.pools[0].accounts[0];
    expect(account.connectionId).toBe("conn-x1");
    // One alias per value, whatever the field: the id "opus" equals the connection id.
    expect(account.modelWindows.windows[0].id).toBe("conn-x1");
    expect(account.dimensions[0]).toMatchObject({ name: "dim-x1", window: "5h" });
    expect(account.dimensions[1]).toMatchObject({ id: "dim-x2", window: "7d" });
    expect(JSON.stringify(out)).not.toContain("acme");
  });

  it("gives a value one alias across /status and /quota in one run", () => {
    const aliases = createAliasTable();
    const status = loadFixture("claude-status.json", NOW_MS);
    status.accountQuotas[0].connectionId = "conn-acme-claude";
    const quota = loadFixture("claude-quota.json", NOW_MS);
    quota.pools[0].accounts[0].connectionId = "conn-acme-claude";
    const s = sanitize(status, { aliases });
    const q = sanitize(quota, { schema: QUOTA_SCHEMA, aliases });
    expect(s.accountQuotas[0].connectionId).toBe("conn-x1");
    expect(q.pools[0].accounts[0].connectionId).toBe("conn-x1");
  });

  it("never issues an alias that a value of the run contains, and refuses one issued earlier", () => {
    const aliases = createAliasTable();
    const status = loadFixture("codex-status.json", NOW_MS);
    status.accountQuotas[0].label = "team conn-x1 and account-x1";
    status.accountQuotas[0].connectionId = "conn-acme";
    const out = sanitize(status, { aliases });
    expect(out.accountQuotas[0].connectionId).toBe("conn-x2");
    expect(out.accountQuotas[0].label).toBe("account-x2");
    const quota = loadFixture("claude-quota.json", NOW_MS);
    quota.pools[0].name = "conn-x2";
    expect(() => sanitize(quota, { schema: QUOTA_SCHEMA, aliases })).toThrow(
      "a value equals an alias issued earlier in this run",
    );
  });

  it("refuses a recording whose kept values equal a key", () => {
    const status = loadFixture("codex-status.json", NOW_MS);
    status.accountQuotas[0].plan = "ENTERPRISE";
    expect(() => sanitize(status, { secrets: ["enterprise"] })).toThrow("recording still contains a key");
  });
});

describe("replayDifferences", () => {
  const ok = (windows: unknown[], planLabel = "Max 5x · 7d $1.42") => ({
    usage: { status: "ok", planLabel, windows },
  });
  const w = (label: string, extra: Record<string, unknown> = {}) => ({
    id: label,
    label,
    kind: "custom",
    model: null,
    usedPercent: 50,
    resetsAt: null,
    cost: null,
    ...extra,
  });

  const none = new Map<string, string>();

  it("notices a changed share period, metric, model, cost, or spend", () => {
    expect(replayDifferences(ok([w("Share 5h")]), ok([w("Share 7d")]), none, NOW_MS)).toEqual(["windows"]);
    expect(
      replayDifferences(
        ok([w("Key 7d in", { usedPercent: 30 }), w("Key 7d out", { usedPercent: 70 })]),
        ok([w("Key 7d in", { usedPercent: 70 }), w("Key 7d out", { usedPercent: 30 })]),
        none,
        NOW_MS,
      ),
    ).toEqual(["windows"]);
    expect(replayDifferences(ok([w("Key 1d tok")]), ok([w("Key 1d req")]), none, NOW_MS)).toEqual(["windows"]);
    expect(
      replayDifferences(ok([w("Key 1d", { cost: { usedUsdCents: 500, limitUsdCents: 2000 } })]), ok([w("Key 1d")]), none, NOW_MS),
    ).toEqual(["windows"]);
    expect(
      replayDifferences(ok([], "Plan-x1 · 7d $1.42"), ok([], "Plan-x1 · 7d $1.43"), none, NOW_MS),
    ).toEqual(["plan label"]);
    expect(replayDifferences(ok([], "Prolite · 7d $0.26"), ok([], "Plus · 7d $0.26"), none, NOW_MS)).toEqual([
      "plan label",
    ]);
  });

  it("maps aliases back to the values they replaced, and nothing else", () => {
    const reverse = new Map([
      ["pool-x1", "east-5h"],
      ["pool-x2", "west"],
      ["9001", "7"],
      ["9002", "13"],
      ["limit-x1", "budget"],
    ]);
    expect(
      replayDifferences(
        ok([
          w("Sonnet east-5h#7", { id: "model:east_5h:s7:weekly_sonnet_7d", model: "Sonnet east-5h#7" }),
          w("Share 7d west#13", { id: "share:west:s13:7d" }),
          w("Key 1d", { id: "limit:budget" }),
        ]),
        ok([
          w("Key 1d", { id: "limit:limit_x1" }),
          w("Share 7d pool-x2#9002", { id: "share:pool_x2:s9002:7d" }),
          w("Sonnet pool-x1#9001", { id: "model:pool_x1:s9001:weekly_sonnet_7d", model: "Sonnet pool-x1#9001" }),
        ]),
        reverse,
        NOW_MS,
      ),
    ).toEqual([]);
    // Two accounts merged into one slot do not map back.
    expect(
      replayDifferences(
        ok([w("Share 5h #1", { id: "share:p:s1:5h" }), w("Share 7d #7", { id: "share:p:s7:7d" })]),
        ok([w("Share 5h #1", { id: "share:p:s1:5h" }), w("Share 7d #1", { id: "share:p:s1:7d" })]),
        new Map([["1", "7"]]),
        NOW_MS,
      ),
    ).toEqual(["windows"]);
  });

  it("compares only the spend of an aliased plan", () => {
    const plans = new Map([
      ["plan-x1", "Acme Gold"],
      ["9001", "4711"],
    ]);
    expect(replayDifferences(ok([], "7d $1.42"), ok([], "Plan X1 · 7d $1.42"), plans, NOW_MS)).toEqual([]);
    expect(replayDifferences(ok([], "7d $1.42"), ok([], "Plan X1 · 7d $1.43"), plans, NOW_MS)).toEqual(["plan label"]);
    expect(replayDifferences(ok([], "4711"), ok([], "9001"), plans, NOW_MS)).toEqual([]);
    // Not an alias of this run: compared exactly.
    expect(replayDifferences(ok([], "7d $1.42"), ok([], "Plan X2 · 7d $1.42"), plans, NOW_MS)).toEqual(["plan label"]);
    // A plan shown whole: `·` and `$` are outside the shown character set.
    expect(replayDifferences(ok([], "Acme Gold · 7d $99"), ok([], "Acme Gold · 7d $99"), none, NOW_MS)).toEqual([]);
  });

  it("treats a reset that elapsed by the comparison time as elapsed on both sides", () => {
    const soon = new Date(NOW_MS + 300).toISOString();
    expect(replayDifferences(ok([w("Key 1d", { resetsAt: soon })]), ok([w("Key 1d")]), none, NOW_MS + 350)).toEqual([]);
  });
});

describe("recording and replay through the plugin in the fake host", () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    for (const close of closers.splice(0)) await close();
  });

  async function record(routes: Record<string, unknown>, keys: Record<string, string>) {
    const upstream = await startMockOmniRoute({ routes });
    closers.push(upstream.close);
    const names = new Map<string, string>();
    for (const [provider, key] of Object.entries(keys)) if (!names.has(key)) names.set(key, provider);
    const proxy = await startMockOmniRoute({
      upstream: upstream.baseUrl,
      secrets: Object.values(keys),
      recordNames: names,
    });
    closers.push(proxy.close);
    const server = await import("../server.js");
    const original = await readThroughFakeHost(proxy.baseUrl, keys, server);
    await proxy.settled();
    proxy.stopRecording();
    return { proxy, original, names, server };
  }

  it("replays the same readings for all three providers", async () => {
    const keys = { codex: KEYS.codex, claude: KEYS.claude, antigravity: KEYS.antigravity };
    const { proxy, original, server } = await record(ROUTES, keys);
    expect(proxy.recordErrors).toEqual([]);
    expect([...proxy.recordings.keys()].sort()).toEqual([
      "antigravity-status.json",
      "claude-claude-quota.json",
      "claude-status.json",
      "codex-status.json",
    ]);
    const replayed = await replayRecordings(
      proxy.recordings,
      { codex: "codex", claude: "claude", antigravity: "antigravity" },
      server,
    );
    for (const providerId of ["codex", "claude-code", "acp-antigravity"]) {
      expect(original[providerId].usage.status).toBe("ok");
      expect(
        replayDifferences(original[providerId], replayed[providerId], proxy.recordingAliases.reverse(), Date.now()),
        providerId,
      ).toEqual([]);
    }
  });

  async function replaysSame(routes: Record<string, unknown>, keys: Record<string, string>, providerId: string) {
    const { proxy, original, server } = await record(routes, keys);
    expect(proxy.recordErrors).toEqual([]);
    const names = Object.fromEntries(Object.keys(keys).map((provider) => [provider, provider]));
    const replayed = await replayRecordings(proxy.recordings, names, server);
    expect(original[providerId].usage.status).toBe("ok");
    expect(
      replayDifferences(original[providerId], replayed[providerId], proxy.recordingAliases.reverse(), Date.now()),
    ).toEqual([]);
    return { original, replayed };
  }

  it("replays accounts with explicit and implicit slots, and two named pools, the same", async () => {
    const quota = loadFixture("claude-quota.json", NOW_MS + 3600_000 * 24 * 365 * 10);
    const account = quota.pools[0].accounts[0];
    const copy = (extra: Record<string, unknown>) => ({ ...JSON.parse(JSON.stringify(account)), ...extra });
    quota.pools[0].accounts = [copy({}), copy({ slot: 7, connectionId: "conn-b" }), copy({ slot: 8, connectionId: "conn-c" })];
    quota.pools.push({
      ...JSON.parse(JSON.stringify(quota.pools[0])),
      id: "pool-other",
      name: "west",
      accounts: [copy({ slot: 7, connectionId: "conn-d" }), copy({ slot: 13, connectionId: "conn-e" })],
    });
    quota.pools[0].name = "east-5h";
    const routes = {
      [KEYS.claude]: { status: { fixture: "claude-status.json" }, quota: { claude: { body: quota } } },
    };
    const { original } = await replaysSame(routes, { claude: KEYS.claude }, "claude-code");
    // The scenario really shows per-account windows with pool names and slots.
    expect(JSON.stringify(original["claude-code"].usage.windows)).toMatch(/west#13/u);
  });

  it("replays budgets of different token metrics the same", async () => {
    const status = loadFixture("codex-status.json", NOW_MS + 3600_000 * 24 * 365 * 10);
    status.limits = [
      { id: "budget-in", metric: "tokens", tokenMetric: "input", window: "weekly", limit: 100, used: 30 },
      { id: "budget-out", metric: "tokens", tokenMetric: "output", window: "weekly", limit: 100, used: 70 },
      { id: "req", metric: "requests", window: "daily", limit: 10, used: 1, scope: { type: "key", value: "dev-5h" } },
      { id: "req-2", metric: "requests", window: "daily", limit: 20, used: 4, scope: { type: "key", value: "ops" } },
    ];
    const routes = {
      [KEYS.codex]: { status: { body: status }, quota: { codex: { http: 404 } } },
    };
    const { original } = await replaysSame(routes, { codex: KEYS.codex }, "codex");
    expect(JSON.stringify(original.codex.usage.windows)).toContain("dev-5h");
  });

  it.each([
    ["a private plan", "Acme Gold", undefined],
    ["a plan equal to the account label", "Acme Gold", "Acme Gold"],
    ["a numeric plan equal to the first number alias", 9001, undefined],
  ])("replays %s the same", async (_name, plan, label) => {
    const status = loadFixture("codex-status.json", NOW_MS + 3600_000 * 24 * 365 * 10);
    status.accountQuotas[0].plan = plan;
    if (label !== undefined) status.accountQuotas[0].label = label;
    const routes = {
      [KEYS.codex]: { status: { body: status }, quota: { codex: { http: 404 } } },
    };
    await replaysSame(routes, { codex: KEYS.codex }, "codex");
  });

  it.each([
    ["string slots", ["first", "second"], "p1"],
    ["a slot equal to the next number alias", [9002, 17], "p1"],
    ["slots equal to number aliases", [9001, 9002], "p1"],
    ["a pool name containing a number alias", [7, 8], "east-9001"],
    ["a pool name equal to a string alias", [7, 8], "pool-x1"],
  ])("replays accounts with %s the same", async (_name, slotValues, poolName) => {
    const quota = loadFixture("claude-quota.json", NOW_MS + 3600_000 * 24 * 365 * 10);
    const account = quota.pools[0].accounts[0];
    quota.pools[0].name = poolName;
    quota.pools[0].accounts = (slotValues as Array<string | number>).map((slot, i) => ({
      ...JSON.parse(JSON.stringify(account)),
      slot,
      connectionId: `conn-${i}`,
    }));
    const routes = {
      [KEYS.claude]: { status: { fixture: "claude-status.json" }, quota: { claude: { body: quota } } },
    };
    await replaysSame(routes, { claude: KEYS.claude }, "claude-code");
  });

  it("records any 2xx response, and refuses an invalid one", async () => {
    const valid = {
      [KEYS.claude]: {
        status: { fixture: "claude-status.json", code: 203 },
        quota: { claude: { body: { pools: [] }, code: 203 } },
      },
    };
    const { proxy } = await record(valid, { claude: KEYS.claude });
    expect(proxy.recordErrors).toEqual([]);
    expect([...proxy.recordings.keys()].sort()).toEqual(["claude-claude-quota.json", "claude-status.json"]);
    const invalid = {
      [KEYS.claude]: { status: { fixture: "claude-status.json" }, quota: { claude: { body: { pools: null }, code: 203 } } },
    };
    const refused = await record(invalid, { claude: KEYS.claude });
    expect(refused.proxy.recordErrors).toHaveLength(1);
  });

  it.each([
    ["slots that differ only in spaces", ["A", " A"]],
    ["slots with surrounding spaces", [" East ", "west"]],
  ])("replays %s the same", async (_name, slotValues) => {
    const quota = loadFixture("claude-quota.json", NOW_MS + 3600_000 * 24 * 365 * 10);
    const account = quota.pools[0].accounts[0];
    quota.pools[0].accounts = slotValues.map((slot, i) => ({
      ...JSON.parse(JSON.stringify(account)),
      slot,
      connectionId: `conn-${i}`,
    }));
    const routes = {
      [KEYS.claude]: { status: { fixture: "claude-status.json" }, quota: { claude: { body: quota } } },
    };
    const { original, replayed } = await replaysSame(routes, { claude: KEYS.claude }, "claude-code");
    expect(replayed["claude-code"].usage.windows).toHaveLength(original["claude-code"].usage.windows.length);
  });

  it("records a key shared by two providers once", async () => {
    const shared = KEYS.codex;
    // Fixed timestamps: both providers read the same response.
    const status = loadFixture("codex-status.json", NOW_MS + 3600_000 * 24 * 365 * 10);
    const routes = {
      [shared]: { status: { body: status }, quota: { codex: { http: 404 }, claude: { http: 404 } } },
    };
    const { proxy, original, server } = await record(routes, { codex: shared, claude: shared });
    expect(proxy.recordErrors).toEqual([]);
    expect([...proxy.recordings.keys()]).toEqual(["codex-status.json"]);
    const replayed = await replayRecordings(proxy.recordings, { codex: "codex", claude: "codex" }, server);
    for (const providerId of ["codex", "claude-code"]) {
      expect(
        replayDifferences(original[providerId], replayed[providerId], proxy.recordingAliases.reverse(), Date.now()),
      ).toEqual([]);
    }
  });

  it("refuses a second endpoint with a private name, without its value", async () => {
    const quota = loadFixture("claude-quota.json");
    quota.pools[0].accounts[0].modelWindows.windows[0].label = "weekly private-17 (7d)";
    const routes = {
      [KEYS.claude]: { status: { fixture: "claude-status.json" }, quota: { claude: { body: quota } } },
    };
    const { proxy } = await record(routes, { claude: KEYS.claude });
    expect(proxy.recordErrors).toEqual([
      "/v1/me/quota/claude: unlisted window name at pools[0].accounts[0].modelWindows.windows[0].label",
    ]);
    expect([...proxy.recordings.keys()]).toEqual(["claude-status.json"]);
  });

  it("refuses two different responses for one shared key", async () => {
    let used = 30;
    const body = () => {
      const status = loadFixture("codex-status.json", NOW_MS);
      status.accountQuotas[0].quotas.weekly.usedPercentage = used++;
      return status;
    };
    const routes = {
      [KEYS.codex]: { status: { body }, quota: { codex: { http: 404 }, claude: { http: 404 } } },
    };
    const { proxy } = await record(routes, { codex: KEYS.codex, claude: KEYS.codex });
    expect(proxy.recordErrors).toEqual(["/v1/me/status: two responses for one key differ; run again"]);
  });

  it("refuses a request that arrives after the recordings were checked", async () => {
    const routes = { [KEYS.codex]: { status: { fixture: "codex-status.json" } } };
    const { proxy } = await record(routes, { codex: KEYS.codex });
    const late = await fetch(`${proxy.baseUrl}/v1/me/status`, { headers: { authorization: `Bearer ${KEYS.codex}` } });
    expect(late.status).toBe(503);
    const head = await fetch(`${proxy.baseUrl}/v1/me/status`, { method: "HEAD" });
    expect(head.status).toBe(503);
    await proxy.settled();
    expect(proxy.recordErrors).toEqual([
      "/v1/me/status: a request arrived after the recordings were checked",
      "/v1/me/status: a request arrived after the recordings were checked",
    ]);
  });

  it.each([
    ["null", null],
    ["pools: null", { pools: null }],
    ["a negative percentage", "negative"],
    ["a share status of the wrong type", "status"],
  ])("refuses a quota response the plugin would not accept: %s", async (_name, variant) => {
    let body: unknown = variant;
    if (variant === "negative" || variant === "status") {
      const quota = loadFixture("claude-quota.json");
      const account = quota.pools[0].accounts[0];
      if (variant === "negative") account.modelWindows.windows[0].usedPercent = -5;
      else account.dimensions[0].yourShare.status = 42;
      body = quota;
    }
    const routes = {
      [KEYS.claude]: { status: { fixture: "claude-status.json" }, quota: { claude: { body } } },
    };
    const { proxy } = await record(routes, { claude: KEYS.claude });
    expect(proxy.recordErrors).toHaveLength(1);
    expect(proxy.recordErrors[0]).toMatch(/^\/v1\/me\/quota\/claude: /u);
    expect([...proxy.recordings.keys()]).toEqual(["claude-status.json"]);
  });

  it("never quotes an invalid response in its refusal", async () => {
    const routes = { [KEYS.codex]: { status: { raw: `{"label":"ja@acme.example", ${KEYS.codex}` } } };
    const { proxy } = await record(routes, { codex: KEYS.codex });
    expect(proxy.recordErrors).toEqual(["/v1/me/status: the response is not valid JSON"]);
  });
});
