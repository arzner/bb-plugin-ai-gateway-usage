/**
 * Sanitizer for recordings of real OmniRoute responses (`npm run livecheck:bb
 * -- --gateway … --keys-file … --record <dir>`), the starting point for new
 * fixtures in tests/fixtures/omniroute/.
 *
 * Each endpoint has a schema that mirrors src/adapters/omniroute-schemas.ts,
 * including which fields are required (tests/recording-sanitizer.test.ts keeps
 * them in step). Fields the schema does not list are dropped. Per field:
 *
 * - numbers and booleans are kept where the schema expects them; timestamps
 *   are re-serialized from the parsed date (`toISOString()`), never copied;
 * - identifiers and free text of any type (ids, names, labels, connection
 *   ids, pool names, slots, scope values) always become aliases (`conn-x1`,
 *   `pool-x1`; numbers from 9001) from one alias table per run, so a value
 *   seen in /v1/me/status and /v1/me/quota/<provider> keeps one alias (slots
 *   are compared untrimmed, so they have aliases of their own);
 * - fields the adapter reads meaning from (providers, metrics, windows, units,
 *   sources, share status, quota window names, model window labels, …) keep
 *   only values from explicit lists, the way the adapter compares them;
 *   any other value refuses the whole recording, naming the field's path but
 *   never the value. The plan is the exception: a customer's plan name only
 *   names the badge, so it becomes an alias (`plan-x1`);
 * - a pool dimension's share period is derived the way the adapter derives
 *   it and written to `window` (`5h`, `7d`, `1d`), its names become aliases.
 *
 * Both the response and its sanitized form must pass the plugin's own Zod
 * schema for the endpoint, so a recording never holds what the adapter would
 * ignore.
 *
 * The serialized result is refused when it still contains a key (verbatim or
 * reformatted), the gateway's host name, an e-mail address, or a token-like
 * string.
 */
import { omniRouteQuotaResponseSchema, omniRouteStatusResponseSchema } from "../src/adapters/omniroute-schemas.ts";
import { containsKey } from "./livecheck-scenarios.mjs";

/** A refusal: the message names a field path, never a value. */
export class RecordingRefused extends Error {}

// ---------------------------------------------------------------------------
// Public names
// ---------------------------------------------------------------------------

const CLAUDE_FAMILIES = ["opus", "sonnet", "haiku"];
const CLAUDE_IDS = [
  "claude-opus-4",
  "claude-opus-4-1",
  "claude-opus-4-5",
  "claude-opus-4-6",
  "claude-sonnet-4",
  "claude-sonnet-4-5",
  "claude-sonnet-4-6",
  "claude-haiku-4-5",
  "claude-3-7-sonnet",
  "claude-3-5-sonnet",
  "claude-3-5-haiku",
].flatMap((id) => [id, `${id}-thinking`]);
const GPT_IDS = [
  "gpt-5",
  "gpt-5-codex",
  "gpt-5.1",
  "gpt-5.1-codex",
  "gpt-5.1-codex-max",
  "gpt-5.1-codex-mini",
  "gpt-5.2",
  "gpt-5.2-codex",
  "gpt-5.3-codex",
  "gpt-5.3-codex-spark",
];
const GEMINI_IDS = ["gemini-2.5-pro", "gemini-2.5-flash", "gemini-3-pro", "gemini-3-flash", "gemini-3-pro-high", "gemini-3-pro-low"];
const MODELS = [...CLAUDE_FAMILIES, ...CLAUDE_IDS, ...GPT_IDS, ...GEMINI_IDS, "spark", "reserve", "code review"];

/**
 * Exactly the quota window names (accountQuotas[].quotas keys) and model
 * window labels (pools[].accounts[].modelWindows.windows[].label) that may be
 * kept. One list for both endpoints, so a name is treated the same in both.
 */
export const PUBLIC_WINDOW_NAMES = new Set([
  "session",
  "weekly",
  "5h",
  "7d",
  "session (5h)",
  "weekly (7d)",
  "gemini_session",
  "gemini_weekly",
  "claude_gpt_session",
  "claude_gpt_weekly",
  "code_review",
  "code_review_weekly",
  "code_review_session",
  "code_review_5h",
  "spark_session",
  "spark_weekly",
  "reserve_session",
  "reserve_weekly",
  ...CLAUDE_IDS,
  ...MODELS.flatMap((model) => [
    `session ${model}`,
    `weekly ${model}`,
    `session ${model} (5h)`,
    `weekly ${model} (7d)`,
  ]),
  ...GPT_IDS.flatMap((id) => {
    const slug = id.replace(/[.-]/gu, "_");
    return [`${slug}_session`, `${slug}_weekly`];
  }),
]);

const lowerSet = (values) => ({ values: new Set(values), canonical: (v) => v.trim().toLowerCase() });
const exactSet = (values) => ({ values: new Set(values), canonical: (v) => v });

const PROVIDERS = lowerSet([
  "codex",
  "openai",
  "openai-codex",
  "claude",
  "anthropic",
  "claude-code",
  "agy",
  "antigravity",
  "acp-antigravity",
  "google-antigravity",
]);
const PLANS = lowerSet(
  ["free", "go", "plus", "pro", "prolite", "max", "max_5x", "max_20x", "ultra", "team", "business", "enterprise", "education", "edu"].flatMap(
    (plan) =>
      ["", "default_"].flatMap((d) =>
        ["", "claude_", "codex_", "openai_", "agy_", "antigravity_", "anthropic_"].map((p) => `${d}${p}${plan}`),
      ),
  ),
);
const METRICS = lowerSet(["usd", "tokens", "requests"]);
const TOKEN_METRICS = lowerSet(["input", "output", "total", "cacheread", "cachecreation", "reasoning"]);
const LIMIT_WINDOWS = lowerSet(["minute", "hourly", "daily", "weekly", "monthly"]);
const SOURCES = lowerSet(["budget", "key_quota", "token_limit", "usage_limit"]);
// The adapter compares `scope.type !== "global"` exactly.
const SCOPE_TYPES = exactSet(["global", "key", "model", "provider", "connection"]);
const COST_PERIODS = lowerSet(["daily", "weekly", "monthly"]);
const CURRENCIES = exactSet(["USD"]);
const REASONS = lowerSet([
  "connection_lookup_failed",
  "not_supported",
  "fetch_failed",
  "not_available",
  "store_unavailable",
  "percent_attribution_unavailable",
  "window_not_reported",
]);
// The adapter compares these exactly (`unit === "percent"`, `status === "unavailable"`).
const UNITS = exactSet(["percent", "usd", "tokens", "requests"]);
const SHARE_STATUSES = exactSet(["active", "idle", "exhausted", "exceeded", "paused", "unavailable"]);
const SPANS = exactSet(["5h", "7d", "1d", "session", "weekly", "daily"]);
const MODEL_WINDOW_KINDS = exactSet(["five-hour", "daily", "weekly", "custom", "session"]);

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const NUM = { kind: "num" };
const BOOL = { kind: "bool" };
const TIME = { kind: "time" };
const listed = (set) => ({ kind: "listed", set });
const alias = (prefix) => ({ kind: "alias", prefix });
const PLAN = { kind: "plan" };
const WINDOW_NAME = { kind: "windowName" };
const obj = (fields, required = []) => ({ kind: "object", fields, required: new Set(required) });
const arr = (item) => ({ kind: "array", item });
/** An object keyed by quota window names, each value following `item`. */
const windowMap = (item) => ({ kind: "windows", item });
const DIMENSION = { kind: "dimension" };

const TOKENS = obj({ input: NUM, output: NUM, cacheRead: NUM, cacheCreation: NUM, reasoning: NUM, total: NUM });
const PERIOD_USAGE = obj({
  periodStartAt: TIME,
  resetAt: TIME,
  costUsd: NUM,
  listPriceUsd: NUM,
  requests: NUM,
  unpricedRequests: NUM,
  tokens: TOKENS,
});
const QUOTA_ENTRY = obj({ usedPercentage: NUM, remainingPercentage: NUM, used: NUM, total: NUM, resetAt: TIME });

export const STATUS_SCHEMA = obj({
  apiKey: obj({ id: alias("key"), name: alias("key") }),
  usage: obj({
    cost: obj({
      period: listed(COST_PERIODS),
      currency: listed(CURRENCIES),
      usedUsd: NUM,
      limitUsd: NUM,
      remainingUsd: NUM,
      usedPercent: NUM,
      resetAt: TIME,
      listPriceUsd: NUM,
    }),
    daily: PERIOD_USAGE,
    weekly: PERIOD_USAGE,
  }),
  limits: arr(
    obj(
      {
        id: alias("limit"),
        source: listed(SOURCES),
        metric: listed(METRICS),
        tokenMetric: listed(TOKEN_METRICS),
        scope: obj({ type: listed(SCOPE_TYPES), value: alias("scope") }, ["type"]),
        window: listed(LIMIT_WINDOWS),
        limit: NUM,
        used: NUM,
        utilization: NUM,
        exceeded: BOOL,
        resetAt: TIME,
      },
      ["metric", "window", "limit", "used"],
    ),
  ),
  accountQuotas: arr(
    obj(
      {
        provider: listed(PROVIDERS),
        connectionId: alias("conn"),
        label: alias("account"),
        available: BOOL,
        reason: { kind: "reason" },
        stale: BOOL,
        fetchedAt: TIME,
        plan: PLAN,
        quotas: windowMap(QUOTA_ENTRY),
      },
      ["provider"],
    ),
  ),
});

const MODEL_WINDOW = obj(
  {
    id: alias("mw"),
    label: WINDOW_NAME,
    usedPercent: NUM,
    resetAt: TIME,
    window: listed(SPANS),
    kind: listed(MODEL_WINDOW_KINDS),
  },
  ["label", "usedPercent"],
);

export const QUOTA_SCHEMA = obj(
  {
    pools: arr(
      obj({
        id: alias("pool"),
        ref: alias("pool"),
        name: alias("pool"),
        weight: NUM,
        cap: obj({ unit: listed(UNITS), value: NUM }, ["unit", "value"]),
        accounts: arr(
          obj({
            connectionId: alias("conn"),
            provider: listed(PROVIDERS),
            // The adapter uses a slot as it is, untrimmed.
            slot: { kind: "alias", prefix: "slot", exact: true },
            label: alias("account"),
            modelWindows: obj({ windows: arr(MODEL_WINDOW) }),
            dimensions: arr(DIMENSION),
          }),
        ),
      }),
    ),
  },
  ["pools"],
);

/** Fields of a pool dimension, for the schema mirror test. */
export const DIMENSION_FIELDS = obj({
  id: alias("dim"),
  key: alias("dim"),
  name: alias("dim"),
  label: alias("dim"),
  window: listed(SPANS),
  unit: listed(UNITS),
  account: obj({ usedPercent: NUM, resetAt: TIME }),
  yourShare: obj({ status: listed(SHARE_STATUSES), fairShare: NUM, consumed: NUM, remaining: NUM }),
});

/** The plugin's own Zod schema for each recording schema. */
const ADAPTER_SCHEMAS = new Map([
  [STATUS_SCHEMA, omniRouteStatusResponseSchema],
  [QUOTA_SCHEMA, omniRouteQuotaResponseSchema],
]);

/** The recording schema for an OmniRoute path, or null when it is not recorded. */
export function recordingSchema(path) {
  if (path === "/v1/me/status") return STATUS_SCHEMA;
  if (/^\/v1\/me\/quota\/[a-z]+$/u.test(path)) return QUOTA_SCHEMA;
  return null;
}

// ---------------------------------------------------------------------------
// Aliases
// ---------------------------------------------------------------------------

/** First numeric alias candidate. */
export const FIRST_NUMBER_ALIAS = 9001;

/**
 * Every string and number in a response, and the digit runs inside its
 * strings: what an alias must never equal or be part of.
 */
function rawValues(value, out = { strings: [], numbers: new Set() }) {
  if (typeof value === "string") {
    out.strings.push(value.toLowerCase());
    for (const run of value.match(/\d+/gu) ?? []) out.numbers.add(Number(run));
  } else if (typeof value === "number") {
    out.numbers.add(value);
  } else if (Array.isArray(value)) {
    for (const item of value) rawValues(item, out);
  } else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      rawValues(key, out);
      rawValues(item, out);
    }
  }
  return out;
}

/** The largest number of accounts in one pool: the adapter's implicit slots run 1..n. */
function implicitSlotCount(value) {
  const pools = Array.isArray(value?.pools) ? value.pools : [];
  return Math.max(0, ...pools.map((pool) => (Array.isArray(pool?.accounts) ? pool.accounts.length : 0)));
}

/**
 * A new alias table for one run. `alias(raw, prefix, exact)` gives every
 * distinct value one alias: strings are compared trimmed (as the adapter
 * does), or as they are with `exact` (slots); an empty string stays empty. String aliases look like `pool-x1`, numbers count
 * up from 9001. `reserve(response)` is called for every response before it is
 * sanitized: a candidate alias is skipped when any value of the run equals it
 * or contains it (or, for a number, one of the adapter's implicit slots does),
 * and a response that contains an alias already issued is refused. So an
 * alias is never part of anything else, and a replay can map it back
 * (`reverse()`: alias -> raw, as strings).
 */
export function createAliasTable() {
  const table = new Map();
  const reverse = new Map();
  const counters = new Map();
  const strings = [];
  const numbers = new Set();
  let slots = 0;
  let nextNumber = FIRST_NUMBER_ALIAS;
  const stringTaken = (candidate) => {
    const forms = [candidate, candidate.replace(/-/gu, "_"), candidate.replace(/-/gu, "")];
    return strings.some((raw) => forms.some((form) => raw.includes(form)));
  };
  const numberTaken = (candidate) => numbers.has(candidate) || candidate <= slots;
  return {
    reserve(response) {
      const raw = rawValues(response);
      const count = implicitSlotCount(response);
      for (const alias of reverse.keys()) {
        const numeric = /^\d+$/u.test(alias);
        const forms = [alias, alias.replace(/-/gu, "_"), alias.replace(/-/gu, "")];
        if (numeric ? raw.numbers.has(Number(alias)) || Number(alias) <= count : raw.strings.some((v) => forms.some((f) => v.includes(f)))) {
          throw new RecordingRefused("a value equals an alias issued earlier in this run");
        }
      }
      strings.push(...raw.strings);
      for (const n of raw.numbers) numbers.add(n);
      slots = Math.max(slots, count);
    },
    alias(raw, prefix, exact = false) {
      if (typeof raw === "string" && (exact ? raw : raw.trim()) === "") return "";
      const value = typeof raw === "string" && !exact ? raw.trim() : raw;
      const id = `${exact ? "exact" : "trimmed"}:${typeof value}:${JSON.stringify(value)}`;
      if (!table.has(id)) {
        let alias;
        if (typeof value === "number") {
          while (numberTaken(nextNumber)) nextNumber += 1;
          alias = nextNumber++;
        } else {
          let n = counters.get(prefix) ?? 0;
          do n += 1;
          while (stringTaken(`${prefix}-x${n}`));
          counters.set(prefix, n);
          alias = `${prefix}-x${n}`;
        }
        table.set(id, alias);
        reverse.set(String(alias), String(value));
      }
      return table.get(id);
    },
    reverse() {
      return new Map(reverse);
    },
  };
}

// ---------------------------------------------------------------------------
// Sanitizing
// ---------------------------------------------------------------------------

/** The share period the adapter derives for a dimension (resolveSharePeriod). */
export function sharePeriod(dim) {
  const text = (v) => (typeof v === "string" ? v : "");
  const probe = `${text(dim.window)} ${text(dim.name)} ${text(dim.key)} ${text(dim.id)} ${text(dim.label)}`
    .trim()
    .toLowerCase();
  if (/5h|five-hour|five_hour|session/u.test(probe)) return "5h";
  if (/7d|weekly|week/u.test(probe)) return "7d";
  if (/1d|daily|day/u.test(probe)) return "1d";
  return null;
}

function canonicalTime(value) {
  if (typeof value !== "string") return undefined;
  const ms = Date.parse(value);
  // Any time the adapter can parse, as it re-serializes it.
  if (!Number.isFinite(ms)) return undefined;
  return new Date(ms).toISOString();
}

/**
 * Sanitize one gateway response for a recording, following `schema`. Throws
 * `RecordingRefused` for a value outside the explicit lists, a missing
 * required field, or a result that still contains one of `secrets`, one of
 * `forbidden` (the gateway's host name), an e-mail address, or a token-like
 * string.
 */
export function sanitizeRecording(value, { secrets, schema = STATUS_SCHEMA, aliases = createAliasTable(), forbidden = [] }) {
  const DROP = Symbol("drop");
  const refuse = (path, why) => {
    throw new RecordingRefused(`${why} at ${path || "<root>"}`);
  };
  const walk = (node, spec, path) => {
    if (node === null) return null;
    switch (spec.kind) {
      case "num":
        return typeof node === "number" && Number.isFinite(node) ? node : DROP;
      case "bool":
        return typeof node === "boolean" ? node : DROP;
      case "time":
        return canonicalTime(node) ?? DROP;
      case "listed": {
        if (typeof node !== "string") refuse(path, "unexpected type");
        const canonical = spec.set.canonical(node);
        return spec.set.values.has(canonical) ? canonical : refuse(path, "unlisted value");
      }
      case "alias":
        return typeof node === "string" || typeof node === "number" ? aliases.alias(node, spec.prefix, spec.exact) : DROP;
      case "plan": {
        if (typeof node === "string") {
          const canonical = PLANS.canonical(node);
          return PLANS.values.has(canonical) ? canonical : aliases.alias(node, "plan");
        }
        return typeof node === "number" ? aliases.alias(node, "plan") : DROP;
      }
      case "reason": {
        if (typeof node !== "string") return DROP;
        const canonical = REASONS.canonical(node);
        // Any other reason shows the same generic message in the adapter.
        return REASONS.values.has(canonical) ? canonical : aliases.alias(node, "reason");
      }
      case "windowName":
        if (typeof node !== "string") return DROP;
        return PUBLIC_WINDOW_NAMES.has(node) ? node : refuse(path, "unlisted window name");
      case "array":
        return Array.isArray(node)
          ? node.map((item, i) => walk(item, spec.item, `${path}[${i}]`)).filter((v) => v !== DROP)
          : DROP;
      case "object": {
        if (typeof node !== "object" || Array.isArray(node)) return DROP;
        const out = {};
        for (const [key, fieldSpec] of Object.entries(spec.fields)) {
          if (!Object.hasOwn(node, key)) continue;
          const v = walk(node[key], fieldSpec, path ? `${path}.${key}` : key);
          if (v !== DROP) out[key] = v;
        }
        for (const key of spec.required) {
          if (!Object.hasOwn(out, key)) refuse(path ? `${path}.${key}` : key, "missing required field");
        }
        return out;
      }
      case "windows": {
        if (typeof node !== "object" || Array.isArray(node)) return DROP;
        const out = {};
        for (const [key, v] of Object.entries(node)) {
          if (!PUBLIC_WINDOW_NAMES.has(key)) refuse(`${path}.<window name>`, "unlisted window name");
          const walked = walk(v, spec.item, `${path}.${key}`);
          if (walked !== DROP) out[key] = walked;
        }
        return out;
      }
      case "dimension": {
        if (typeof node !== "object" || node === null || Array.isArray(node)) return DROP;
        const out = walk(node, DIMENSION_FIELDS, path);
        if (out === DROP) return DROP;
        const period = sharePeriod(node);
        if (period === null) {
          // A custom period is named after the dimension: nothing public to keep.
          if (Object.hasOwn(node, "unit") && node.unit === "percent") refuse(path, "dimension without a 5h, 7d, or 1d period");
          delete out.window;
        } else {
          out.window = period;
        }
        return out;
      }
      default:
        return DROP;
    }
  };
  aliases.reserve(value);
  const adapterSchema = ADAPTER_SCHEMAS.get(schema);
  if (adapterSchema && !adapterSchema.safeParse(value).success) refuse("", "response does not match the plugin's schema");
  const result = walk(value, schema, "");
  const sanitized = result === DROP ? refuse("", "not a JSON object") : result;
  if (adapterSchema && !adapterSchema.safeParse(sanitized).success) {
    refuse("", "sanitized response does not match the plugin's schema");
  }
  assertPublishable(JSON.stringify(sanitized), secrets, forbidden);
  return sanitized;
}

const EMAIL = /[^\s"@]+@[^\s"@]+\.[^\s"@]+/u;
const TOKEN_LIKE = /\b(?:sk|pk|rk|key)[-_][A-Za-z0-9_-]{8,}/iu;

/** Throws `RecordingRefused` when `text` is not safe to publish as a fixture. */
export function assertPublishable(text, secrets, forbidden = []) {
  if (containsKey(text, secrets)) throw new RecordingRefused("recording still contains a key");
  const lower = text.toLowerCase();
  if (forbidden.some((value) => value.length > 0 && lower.includes(value.toLowerCase()))) {
    throw new RecordingRefused("recording still contains the gateway's host name");
  }
  if (EMAIL.test(text) || TOKEN_LIKE.test(text)) {
    throw new RecordingRefused("recording still contains an e-mail address or a token-like string");
  }
}
