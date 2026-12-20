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
// Recorder sanitization: an allowlist, not a denylist
// ---------------------------------------------------------------------------

/** Fields whose string values are kept when they look like a plain enum. */
const ENUM_FIELDS = new Set([
  "provider", "plan", "metric", "tokenMetric", "window", "source", "unit",
  "status", "currency", "period", "kind", "type",
]);
/** Fields whose string values are kept when they are ISO timestamps. */
const TIME_FIELDS = new Set(["resetAt", "periodStartAt", "fetchedAt", "updatedAt", "createdAt"]);
/** Objects whose keys are data (quota window names), not field names. */
const DYNAMIC_KEY_PARENTS = new Set(["quotas"]);

const ENUM_VALUE = /^[A-Za-z0-9_()\- ]{1,48}$/u;
const ISO_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;
/** Quota window names such as "session (5h)" or "claude-sonnet-4.5"; never hosts. */
const WINDOW_NAME = /^[A-Za-z0-9_()\-. ]{1,48}$/u;
const HOST_LIKE = /[A-Za-z0-9-]+\.[A-Za-z]{2,}(?:\b|$)/u;
const EMAIL = /[^\s"@]+@[^\s"@]+\.[^\s"@]+/u;
const TOKEN_LIKE = /\b(?:sk|pk|rk|key)[-_][A-Za-z0-9_-]{8,}/u;

/**
 * Sanitize a gateway response for a recording. Numbers, booleans, and nulls
 * are kept. A string is kept only in an allowlisted field and only when it
 * looks like an enum value or a timestamp; every other string becomes a stable
 * alias (`redacted-N`). Object keys are kept only when they are plain field
 * names or quota window names; other keys become `field-N`. Throws when the
 * result still contains a known key, an e-mail address, a host name, or a
 * token-like string.
 */
export function sanitizeRecording(value, secrets) {
  const aliases = new Map();
  const alias = (text, prefix) => {
    const id = `${prefix}:${text}`;
    if (!aliases.has(id)) aliases.set(id, `${prefix}-${aliases.size + 1}`);
    return aliases.get(id);
  };
  const safeKey = (key, parentKey) => {
    if (DYNAMIC_KEY_PARENTS.has(parentKey)) {
      return WINDOW_NAME.test(key) && !HOST_LIKE.test(key) ? key : alias(key, "field");
    }
    return /^[A-Za-z][A-Za-z0-9_]{0,48}$/u.test(key) ? key : alias(key, "field");
  };
  const walk = (node, key) => {
    if (Array.isArray(node)) return node.map((item) => walk(item, key));
    if (node && typeof node === "object") {
      return Object.fromEntries(
        Object.entries(node).map(([k, v]) => {
          const outKey = safeKey(k, key);
          return [outKey, walk(v, DYNAMIC_KEY_PARENTS.has(key) ? "__window" : k)];
        }),
      );
    }
    if (typeof node !== "string") return node;
    if (TIME_FIELDS.has(key) && ISO_TIME.test(node)) return node;
    if (ENUM_FIELDS.has(key) && ENUM_VALUE.test(node) && !TOKEN_LIKE.test(node)) return node;
    return alias(node, "redacted");
  };
  const sanitized = walk(value, null);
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

  const record = (key, url, body) => {
    try {
      const sanitized = sanitizeRecording(JSON.parse(body), secrets);
      const who = keyAlias.get(key) ?? "unknown-key";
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
      let upstreamRes;
      let body;
      try {
        upstreamRes = await fetch(new URL(url, upstream), {
          headers: { authorization: req.headers.authorization ?? "", accept: "application/json" },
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
