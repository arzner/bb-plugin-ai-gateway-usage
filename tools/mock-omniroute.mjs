/**
 * Test gateway for the live checks: a loopback HTTP server that answers like
 * OmniRoute's key-scoped self-service API.
 *
 * Mock mode serves fixtures from tests/fixtures/omniroute/ per API key:
 *
 *   routes = {
 *     "<api key>": {
 *       status: { fixture: "codex-status.json" } | { http: 401 } | { raw: "not json" },
 *       quota: { claude: { fixture: "claude-quota.json" }, codex: { http: 404 } },
 *     },
 *   }
 *
 * Unknown keys get 401; unknown paths get 404. Only GET is answered.
 *
 * Proxy mode (`upstream`) forwards every request to a real gateway without
 * following redirects and, with `recordDir`, writes a sanitized copy of each
 * successful JSON response there (see `sanitizeRecording`). Write failures and
 * refused recordings are collected in `recordErrors`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import http from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const FIXTURE_DIR = join(ROOT, "tests", "fixtures", "omniroute");

/** Load a fixture and fill in timestamps relative to `nowMs`. */
export function loadFixture(name, nowMs = Date.now()) {
  const text = readFileSync(join(FIXTURE_DIR, name), "utf8")
    .replaceAll("${FUTURE_5H}", new Date(nowMs + 4 * 3600_000).toISOString())
    .replaceAll("${FUTURE_7D}", new Date(nowMs + 5 * 86400_000).toISOString())
    .replaceAll("${PAST}", new Date(nowMs - 3600_000).toISOString());
  return JSON.parse(text);
}

function bearer(req) {
  const auth = req.headers.authorization ?? "";
  return auth.startsWith("Bearer ") ? auth.slice("Bearer ".length) : null;
}

function respond(res, reply) {
  if (reply.http) {
    res.writeHead(reply.http, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: `HTTP ${reply.http}` }));
    return;
  }
  if (reply.raw !== undefined) {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(reply.raw);
    return;
  }
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify(loadFixture(reply.fixture)));
}

// ---------------------------------------------------------------------------
// Recorder sanitization: a schema per endpoint, unknown fields dropped
// ---------------------------------------------------------------------------

const NUM = { kind: "num" };
const BOOL = { kind: "bool" };
const TIME = { kind: "time" };
/** Short enum-like strings (provider, plan, metric, window, unit, ...). */
const ENUM = { kind: "enum" };
/** Identifiers and free text of any type: replaced by a stable alias. */
const ALIAS = { kind: "alias" };
/** Model window labels such as "weekly sonnet (7d)". */
const WINDOW_LABEL = { kind: "windowLabel" };
const obj = (fields) => ({ kind: "object", fields });
const arr = (item) => ({ kind: "array", item });
/** An object keyed by quota window names, each value following `item`. */
const windows = (item) => ({ kind: "windows", item });

const TOKENS = obj({ input: NUM, output: NUM, cacheRead: NUM, cacheCreation: NUM, reasoning: NUM, total: NUM });
const PERIOD = obj({
  periodStartAt: TIME, resetAt: TIME, costUsd: NUM, listPriceUsd: NUM,
  requests: NUM, unpricedRequests: NUM, tokens: TOKENS,
});
const STATUS_SCHEMA = obj({
  apiKey: obj({ id: ALIAS, name: ALIAS }),
  usage: obj({
    cost: obj({
      period: ENUM, currency: ENUM, usedUsd: NUM, limitUsd: NUM, remainingUsd: NUM,
      usedPercent: NUM, resetAt: TIME, listPriceUsd: NUM,
    }),
    daily: PERIOD,
    weekly: PERIOD,
  }),
  limits: arr(obj({
    id: ALIAS, source: ENUM, metric: ENUM, tokenMetric: ENUM,
    scope: obj({ type: ENUM, value: ALIAS }),
    window: ENUM, limit: NUM, used: NUM, utilization: NUM, exceeded: BOOL, resetAt: TIME,
  })),
  accountQuotas: arr(obj({
    provider: ENUM, connectionId: ALIAS, label: ALIAS, available: BOOL, reason: ALIAS,
    stale: BOOL, fetchedAt: TIME, plan: ENUM,
    quotas: windows(obj({ usedPercentage: NUM, remainingPercentage: NUM, used: NUM, total: NUM, resetAt: TIME })),
  })),
});
const QUOTA_SCHEMA = obj({
  provider: ENUM,
  pools: arr(obj({
    id: ALIAS, ref: ALIAS, name: ALIAS, weight: NUM,
    cap: obj({ unit: ENUM, value: NUM }),
    accounts: arr(obj({
      connectionId: ALIAS, provider: ENUM, slot: ALIAS, label: ALIAS,
      modelWindows: obj({
        windows: arr(obj({ id: ALIAS, label: WINDOW_LABEL, usedPercent: NUM, resetAt: TIME, window: ENUM, kind: ENUM })),
      }),
      dimensions: arr(obj({
        id: ALIAS, key: ALIAS, name: ALIAS, label: ALIAS, window: ENUM, unit: ENUM,
        account: obj({ usedPercent: NUM, resetAt: TIME }),
        yourShare: obj({ status: ENUM, fairShare: NUM, consumed: NUM, remaining: NUM }),
      })),
    })),
  })),
});

/** The recording schema for an OmniRoute path, or null when it is not recorded. */
export function recordingSchema(path) {
  if (path === "/v1/me/status") return STATUS_SCHEMA;
  if (/^\/v1\/me\/quota\/[a-z]+$/u.test(path)) return QUOTA_SCHEMA;
  return null;
}

const ENUM_VALUE = /^[a-z0-9][a-z0-9_]*(?:[ -][a-z0-9_()]+){0,3}$/iu;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
const MODEL = "(?:opus|sonnet|haiku|claude|gpt|codex|spark|gemini|flash|pro)(?:[-.][a-z0-9]+){0,3}";
/** Quota window names the adapter maps; anything else becomes `window-N`. */
const KNOWN_WINDOW = new RegExp(
  "^(?:(?:session|weekly|daily)(?: \\((?:5h|7d|1d)\\))?|5h|7d|1d" +
    "|gemini_(?:session|weekly)|claude_gpt_(?:session|weekly)" +
    "|code_review(?:_weekly|_session|_5h)?" +
    `|${MODEL})$`,
  "iu",
);
const KNOWN_WINDOW_LABEL = new RegExp(`^(?:(?:session|weekly|daily) )?(?:${MODEL} )?\\((?:5h|7d|1d)\\)$`, "iu");
const EMAIL = /[^\s"@]+@[^\s"@]+\.[^\s"@]+/u;
const TOKEN_LIKE = /\b(?:sk|pk|rk|key)[-_][A-Za-z0-9_-]{8,}/u;

/**
 * Sanitize a gateway response for a recording, following the endpoint's
 * schema: unknown fields are dropped, numbers/booleans/timestamps are kept
 * only where the schema expects them, short enum values are kept, and every
 * identifier or free-text field (of any type) becomes a stable alias. Quota
 * window names outside the known set become `window-N`. Throws when the result
 * still contains a known key, an e-mail address, or a token-like string.
 */
export function sanitizeRecording(value, secrets, schema = STATUS_SCHEMA) {
  const aliases = new Map();
  const alias = (raw, prefix) => {
    const id = `${prefix}:${JSON.stringify(raw)}`;
    if (!aliases.has(id)) aliases.set(id, `${prefix}-${aliases.size + 1}`);
    return aliases.get(id);
  };
  const DROP = Symbol("drop");
  const walk = (node, spec) => {
    if (node === null) return null;
    switch (spec.kind) {
      case "num":
        return typeof node === "number" ? node : DROP;
      case "bool":
        return typeof node === "boolean" ? node : DROP;
      case "time":
        return typeof node === "string" && ISO_TIME.test(node) ? node : DROP;
      case "enum":
        return typeof node === "string" && ENUM_VALUE.test(node) && node.length <= 48 && !TOKEN_LIKE.test(node)
          ? node
          : typeof node === "number" || typeof node === "boolean"
            ? node
            : alias(node, "redacted");
      case "alias":
        return alias(node, "redacted");
      case "windowLabel":
        return typeof node === "string" && KNOWN_WINDOW_LABEL.test(node) ? node : alias(node, "window");
      case "array":
        return Array.isArray(node) ? node.map((item) => walk(item, spec.item)).filter((v) => v !== DROP) : DROP;
      case "object": {
        if (typeof node !== "object" || Array.isArray(node)) return DROP;
        const out = {};
        for (const [key, fieldSpec] of Object.entries(spec.fields)) {
          if (!Object.hasOwn(node, key)) continue;
          const v = walk(node[key], fieldSpec);
          if (v !== DROP) out[key] = v;
        }
        return out;
      }
      case "windows": {
        if (typeof node !== "object" || Array.isArray(node)) return DROP;
        const out = {};
        for (const [key, v] of Object.entries(node)) {
          const name = KNOWN_WINDOW.test(key) ? key : alias(key, "window");
          const walked = walk(v, spec.item);
          if (walked !== DROP) out[name] = walked;
        }
        return out;
      }
      default:
        return DROP;
    }
  };
  const result = walk(value, schema);
  const sanitized = result === DROP ? {} : result;
  const text = JSON.stringify(sanitized);
  for (const secret of secrets) {
    if (secret && text.includes(secret)) throw new Error("recording still contains a key");
  }
  if (EMAIL.test(text) || TOKEN_LIKE.test(text)) {
    throw new Error("recording still contains an e-mail address or a token-like string");
  }
  return sanitized;
}

// ---------------------------------------------------------------------------

/**
 * Start the test gateway on 127.0.0.1 (ephemeral port unless `port` is set).
 * Returns { baseUrl, requests, recorded, recordErrors, close }.
 */
export function startMockOmniRoute({ routes = {}, upstream, recordDir, secrets = [], port = 0 } = {}) {
  const requests = [];
  const recorded = [];
  const recordErrors = [];
  const keyAlias = new Map(secrets.map((secret, index) => [secret, `key${index + 1}`]));
  const upstreamOrigin = upstream ? new URL(upstream).origin : undefined;

  const record = (key, url, body) => {
    try {
      const who = keyAlias.get(key);
      if (!who) throw new Error("request carried a key that is not in the keys file");
      const sanitized = sanitizeRecording(JSON.parse(body), secrets, recordingSchema(url));
      const name = `${who}${url.replace(/[^A-Za-z0-9]+/gu, "-")}.json`;
      mkdirSync(recordDir, { recursive: true, mode: 0o700 });
      writeFileSync(join(recordDir, name), JSON.stringify(sanitized, null, 2) + "\n", { mode: 0o600 });
      recorded.push({ key: who, url, file: name });
    } catch (error) {
      recordErrors.push(`${url}: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    const key = bearer(req);
    requests.push({ method: req.method, url });

    if (req.method !== "GET") {
      respond(res, { http: 405 });
      return;
    }

    if (upstream) {
      // Forward only OmniRoute's self-service paths, built on the configured
      // origin (never resolved from the request), and only with known keys.
      if (!recordingSchema(url)) {
        respond(res, { http: 404 });
        return;
      }
      if (!key || !keyAlias.has(key)) {
        recordErrors.push(`${url}: request carried a key that is not in the keys file`);
        respond(res, { http: 401 });
        return;
      }
      let upstreamRes;
      let body;
      try {
        upstreamRes = await fetch(`${upstreamOrigin}${url}`, {
          headers: { authorization: `Bearer ${key}`, accept: "application/json" },
          // Never follow a redirect with the key: report it to the plugin as is.
          redirect: "manual",
          signal: AbortSignal.timeout(20_000),
        });
        body = await upstreamRes.text();
      } catch {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "upstream unavailable" }));
        return;
      }
      res.writeHead(upstreamRes.status, {
        "content-type": upstreamRes.headers.get("content-type") ?? "application/json",
      });
      res.end(body);
      if (recordDir && upstreamRes.status === 200) record(key, url, body);
      return;
    }

    const route = key ? routes[key] : undefined;
    if (!route) {
      respond(res, { http: 401 });
      return;
    }
    if (url === "/v1/me/status") {
      respond(res, route.status);
      return;
    }
    const quota = /^\/v1\/me\/quota\/([a-z]+)$/u.exec(url);
    if (quota && route.quota?.[quota[1]]) {
      respond(res, route.quota[quota[1]]);
      return;
    }
    respond(res, { http: 404 });
  });

  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${address.port}`,
        requests,
        recorded,
        recordErrors,
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}
