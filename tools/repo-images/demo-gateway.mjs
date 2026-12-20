/**
 * The demo OmniRoute for tools/repo-images.mjs: the test gateway
 * (tools/mock-omniroute.mjs) serving the neutral demo-*.json fixtures for
 * three random demo keys, so the images show real readings that went
 * through the plugin and bb. `failSome()` then turns two of them into
 * failures (a revoked Codex key, an Antigravity upstream outage) to show
 * how failed readings look.
 */
import { randomBytes } from "node:crypto";

import { startMockOmniRoute } from "../mock-omniroute.mjs";

/** The demo routes for `keys` ({ codex, claude, antigravity }). */
export function demoRoutes(keys) {
  return {
    [keys.codex]: {
      status: { fixture: "demo-codex-status.json" },
      quota: { codex: { http: 404 } },
    },
    [keys.claude]: {
      status: { fixture: "demo-claude-status.json" },
      quota: { claude: { fixture: "demo-claude-quota.json" } },
    },
    [keys.antigravity]: { status: { fixture: "demo-agy-status.json" } },
  };
}

/** Starts the demo gateway with fresh random keys. Returns { baseUrl, keys, requests, errors, failSome, close }. */
export async function startDemoGateway() {
  const key = (name) => `sk-demo-${name}-${randomBytes(12).toString("hex")}`;
  const keys = { codex: key("codex"), claude: key("claude"), antigravity: key("agy") };
  const routes = demoRoutes(keys);
  const gateway = await startMockOmniRoute({ routes });
  return {
    baseUrl: gateway.baseUrl,
    keys,
    requests: gateway.requests,
    errors: gateway.errors,
    failSome() {
      routes[keys.codex].status = { http: 401 };
      routes[keys.antigravity].status = { http: 503 };
    },
    close: gateway.close,
  };
}
