/**
 * Replay sanitized recordings through the plugin in the SDK's fake host (like
 * `npm run livecheck`) and compare the readings with those the plugin showed
 * for the original responses.
 */
import { createFakePluginHost } from "@get-bb/plugin-sdk/testing";

import { KEYS } from "./livecheck-scenarios.mjs";
import { startMockOmniRoute } from "./mock-omniroute.mjs";

const SETTING = { codex: "omnirouteCodexKey", claude: "omnirouteClaudeKey", antigravity: "omnirouteAntigravityKey" };
export const PROVIDER_IDS = { codex: "codex", claude: "claude-code", antigravity: "acp-antigravity" };
const QUOTA_SLUG = { codex: "codex", claude: "claude" };

/**
 * Read every resource of the plugin (`serverModule`, a built or source module
 * whose default export is the plugin) in a fake host, with `keys` (provider ->
 * key) as secret settings and `baseUrl` as the gateway.
 * Returns { [providerId]: getResource result }.
 */
export async function readThroughFakeHost(baseUrl, keys, serverModule) {
  const settings = {
    sourceLabel: "AI Gateway",
    autoDiscoverLocalOmniRoute: false,
    extraTargetsJson: "[]",
    omnirouteBaseUrl: `${baseUrl}/v1`,
  };
  for (const [provider, key] of Object.entries(keys)) settings[SETTING[provider]] = key;
  const { bb, harness } = createFakePluginHost({ pluginId: "ai-gateway-usage", settings });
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
}

/**
 * Serve `recordings` (file name -> { content }) to the plugin: `names` maps
 * each provider to the recording name of its key. A missing quota recording
 * answers 404, as the gateway did when it was not recorded.
 */
export async function replayRecordings(recordings, names, serverModule) {
  const routes = {};
  const keys = {};
  const read = (file) => {
    const entry = recordings.get(file);
    return entry ? { body: JSON.parse(entry.content) } : null;
  };
  for (const [provider, name] of Object.entries(names)) {
    const status = read(`${name}-status.json`);
    if (!status) throw new Error(`no status recording for ${provider}`);
    const route = { status, quota: {} };
    const slug = QUOTA_SLUG[provider];
    if (slug) route.quota[slug] = read(`${name}-${slug}-quota.json`) ?? { http: 404 };
    routes[KEYS[provider]] = route;
    keys[provider] = KEYS[provider];
  }
  const mock = await startMockOmniRoute({ routes });
  try {
    return await readThroughFakeHost(mock.baseUrl, keys, serverModule);
  } finally {
    await mock.close();
  }
}

function slugify(value) {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  return slug.length > 0 ? slug : "item";
}

/** The spend at the end of a plan label (`Prolite · 7d $0.26` -> `7d $0.26`). */
function spendOf(planLabel) {
  return /(?:^| · )(7d ≥?\$[\d.]+)$/u.exec(planLabel ?? "")?.[1] ?? null;
}

/**
 * Differences between an original reading and its replay. The original's
 * identifiers are first replaced with their aliases (`aliasEntries`: raw ->
 * alias, also in slug form inside ids), so the replay must match exactly:
 * status, every window (id, label, kind, model, percentage, reset, cost),
 * and the plan label (only its spend when the plan itself was aliased).
 * Reset times at or before `nowMs` count as elapsed (null) on both sides.
 */
export function replayDifferences(original, replayed, aliasEntries, nowMs) {
  const entries = [...aliasEntries].filter(([raw]) => raw.length > 0).sort((a, b) => b[0].length - a[0].length);
  const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  // Whole values only: an identifier never replaces part of a word.
  const replaceWhole = (text, raw, alias) =>
    text.replace(new RegExp(`(?<![A-Za-z0-9_])${escape(raw)}(?![A-Za-z0-9_])`, "gu"), alias);
  const substitute = (text, isId) => {
    if (typeof text !== "string") return text;
    let out = text;
    for (const [raw, alias] of entries) {
      out = replaceWhole(out, raw, alias);
      if (isId) out = replaceWhole(out, slugify(raw), slugify(alias));
    }
    return out;
  };
  const resets = (value) => (value !== null && Date.parse(value) <= nowMs ? null : value);
  const windows = (result, mapNames) =>
    result.usage.windows.map((w) => ({
      ...w,
      id: mapNames ? substitute(w.id, true) : w.id,
      label: mapNames ? substitute(w.label, false) : w.label,
      model: mapNames ? substitute(w.model, false) : w.model,
      resetsAt: resets(w.resetsAt),
    }));
  const diffs = [];
  const status = (r) => r?.usage?.status ?? "missing";
  if (status(original) !== status(replayed)) {
    diffs.push(`status ${status(original)} -> ${status(replayed)}`);
    return diffs;
  }
  const planA = original.usage.planLabel ?? null;
  const planB = replayed.usage.planLabel ?? null;
  const planAliased = /(?:^|\b)Plan \d+(?: · |$)/u.test(planB ?? "");
  if (planAliased ? spendOf(planA) !== spendOf(planB) : planA !== planB) {
    diffs.push("plan label");
  }
  if (status(original) === "ok") {
    const a = JSON.stringify(windows(original, true));
    const b = JSON.stringify(windows(replayed, false));
    if (a !== b) diffs.push("windows");
  }
  return diffs;
}
