/**
 * Test gateway for the live checks: a loopback HTTP server that answers like
 * OmniRoute's key-scoped self-service API.
 *
 * Mock mode serves fixtures from tests/fixtures/omniroute/ per API key:
 *
 *   routes = {
 *     "<api key>": {
 *       status: { fixture: "codex-status.json" } | { http: 401 } | { raw: "not json" } | { hang: true },
 *       quota: { claude: { fixture: "claude-quota.json" }, codex: { http: 404 } },
 *     },
 *   }
 *
 * Unknown keys get 401; unknown paths get 404. Only GET is answered.
 *
 * Proxy mode (`upstream`) forwards every request to a real gateway unchanged
 * and, with `recordDir`, writes a sanitized copy of each JSON response there.
 * The recorder replaces identifying strings, URLs, and anything that looks
 * like a key, and refuses to write a file that still contains a known key, an
 * e-mail address, or a token-like string.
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
  if (reply.hang) {
    // Never answer: the plugin's own request timeout must fire.
    return;
  }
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

const IDENTIFYING_KEY = /(^id$|Id$|^name$|name$|label|email|owner|user|account$|host)/iu;
const EMAIL = /[^\s"@]+@[^\s"@]+\.[^\s"@]+/u;
const TOKEN_LIKE = /\b(?:sk|pk|rk|key)[-_][A-Za-z0-9_-]{8,}/u;

/**
 * Replace identifying values in a gateway response. Returns the sanitized
 * value; throws when the result still looks like it carries a secret.
 */
export function sanitizeRecording(value, secrets) {
  const aliases = new Map();
  const alias = (text) => {
    if (!aliases.has(text)) aliases.set(text, `redacted-${aliases.size + 1}`);
    return aliases.get(text);
  };
  const walk = (node, key) => {
    if (Array.isArray(node)) return node.map((item) => walk(item, key));
    if (node && typeof node === "object") {
      return Object.fromEntries(Object.entries(node).map(([k, v]) => [k, walk(v, k)]));
    }
    if (typeof node !== "string") return node;
    if (/^https?:\/\//iu.test(node)) return "https://gateway.example.com";
    if (key && IDENTIFYING_KEY.test(key)) return alias(node);
    if (EMAIL.test(node) || TOKEN_LIKE.test(node)) return alias(node);
    return node;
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

/**
 * Start the test gateway on 127.0.0.1 (ephemeral port unless `port` is set).
 * Returns { baseUrl, requests, recorded, close }.
 */
export function startMockOmniRoute({ routes = {}, upstream, recordDir, secrets = [], port = 0 } = {}) {
  const requests = [];
  const recorded = [];
  const keyAlias = new Map(secrets.map((secret, index) => [secret, `key${index + 1}`]));

  const server = http.createServer(async (req, res) => {
    const url = req.url ?? "/";
    const key = bearer(req);
    requests.push({ method: req.method, url, key });

    if (req.method !== "GET") {
      respond(res, { http: 405 });
      return;
    }

    if (upstream) {
      try {
        const upstreamRes = await fetch(new URL(url, upstream), {
          headers: { authorization: req.headers.authorization ?? "", accept: "application/json" },
          signal: AbortSignal.timeout(20_000),
        });
        const body = await upstreamRes.text();
        res.writeHead(upstreamRes.status, {
          "content-type": upstreamRes.headers.get("content-type") ?? "application/json",
        });
        res.end(body);
        if (recordDir && upstreamRes.ok) {
          let json;
          try {
            json = JSON.parse(body);
          } catch {
            return;
          }
          const sanitized = sanitizeRecording(json, secrets);
          const who = keyAlias.get(key) ?? "unknown-key";
          const file = join(recordDir, `${who}${url.replace(/[^A-Za-z0-9]+/gu, "-")}.json`);
          mkdirSync(dirname(file), { recursive: true });
          writeFileSync(file, JSON.stringify(sanitized, null, 2) + "\n", { mode: 0o600 });
          recorded.push(file);
        }
      } catch (error) {
        if (!res.headersSent) {
          res.writeHead(502, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: "upstream unavailable" }));
        }
        if (error instanceof Error && /recording/u.test(error.message)) {
          recorded.push(`refused: ${error.message}`);
        }
      }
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
        close: () =>
          new Promise((done) => {
            server.closeAllConnections?.();
            server.close(() => done());
          }),
      });
    });
  });
}
