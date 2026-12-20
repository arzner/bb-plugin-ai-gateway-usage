/**
 * Replay recorded gateway responses through the built plugin in the SDK's
 * fake host (like `npm run livecheck`), and compare the windows with those
 * the plugin showed for the original responses.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";

import { KEYS } from "./livecheck-scenarios.mjs";
import { startMockOmniRoute } from "./mock-omniroute.mjs";

const SETTING = { codex: "omnirouteCodexKey", claude: "omnirouteClaudeKey", antigravity: "omnirouteAntigravityKey" };
export const PROVIDER_IDS = { codex: "codex", claude: "claude-code", antigravity: "acp-antigravity" };
const QUOTA_SLUG = { codex: "codex", claude: "claude" };

/**
 * `recordings` maps a provider (codex, claude, antigravity) to the recording
 * name of its key. Returns { [providerId]: getResource result }.
 */
export async function replayRecordings(dir, recordings, serverModule) {
  const routes = {};
  const settings = {
    sourceLabel: "AI Gateway",
    autoDiscoverLocalOmniRoute: false,
    extraTargetsJson: "[]",
  };
  for (const [provider, name] of Object.entries(recordings)) {
    const key = KEYS[provider];
    const read = (file) => JSON.parse(readFileSync(join(dir, file), "utf8"));
    const route = { status: { body: read(`${name}-status.json`) }, quota: {} };
    const slug = QUOTA_SLUG[provider];
    if (slug) {
      try {
        route.quota[slug] = { body: read(`${name}-${slug}-quota.json`) };
      } catch (error) {
        if (error?.code !== "ENOENT") throw error;
        route.quota[slug] = { http: 404 };
      }
    }
    routes[key] = route;
    settings[SETTING[provider]] = key;
  }
  const mock = await startMockOmniRoute({ routes });
  try {
    const { bb, harness } = createFakePluginHost({
      pluginId: "ai-gateway-usage",
      settings: { ...settings, omnirouteBaseUrl: `${mock.baseUrl}/v1` },
    });
    try {
      await serverModule.default(bb);
      const listed = await harness.behavior.callRpc("provider-usage.v1.listResources", {});
      const results = {};
      for (const resource of listed.resources) {
        results[resource.providerId] = await harness.behavior.callRpc("provider-usage.v1.getResource", {
          resourceId: resource.id,
          refresh: true,
        });
      }
      return results;
    } finally {
      await harness.lifecycle.dispose();
    }
  } finally {
    await mock.close();
  }
}

/**
 * What a recording must keep: the status, the 7d spend, and, per window, its
 * kind, used percentage, and reset time. Names may differ where the recorder aliased a
 * private value.
 */
export function replayShape(result) {
  const spend = /7d ≥?\$[\d.]+/u.exec(result?.usage?.planLabel ?? "")?.[0] ?? null;
  if (result?.usage?.status !== "ok") return { status: result?.usage?.status ?? "missing", spend };
  return {
    status: "ok",
    spend,
    windows: result.usage.windows
      .map((w) => `${w.kind} ${w.usedPercent} ${w.resetsAt}`)
      .sort(),
  };
}

/** Windows whose names differ between the original and the replay (aliased). */
export function renamedWindows(original, replayed) {
  if (original?.usage?.status !== "ok" || replayed?.usage?.status !== "ok") return 0;
  const names = new Set(replayed.usage.windows.map((w) => `${w.id} ${w.label} ${w.model}`));
  return original.usage.windows.filter((w) => !names.has(`${w.id} ${w.label} ${w.model}`)).length;
}
