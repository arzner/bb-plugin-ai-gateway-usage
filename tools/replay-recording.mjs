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

/** The spend at the end of a plan label (`Prolite · 7d $0.26` -> `7d $0.26`). */
function spendOf(planLabel) {
  // A shown plan name never contains `·` or `$` (formatPlanName's character
  // set), so the spend is always the last segment when present.
  return /(?:^| · )(7d ≥?\$[\d.]+)$/u.exec(planLabel ?? "")?.[1] ?? null;
}

/** The public part of a window label: its first word and its periods. */
function labelSignature(label) {
  return [label.split(/\s+/u)[0] ?? "", ...(label.match(/(?<![A-Za-z0-9])\d+[hdm](?![A-Za-z0-9])/gu) ?? [])];
}

/**
 * Differences between an original reading and its replay.
 *
 * Window ids and whole labels are not compared: parts of them come from
 * identifiers the sanitizer replaced, so they differ by design. What a window
 * means is compared exactly, as a multiset (order may follow the replaced
 * names): kind, model, percentage, reset, cost, and the public part of the
 * label, its first word and its periods (`Share 5h …` -> `Share`, `5h`). The plan label is compared exactly unless the
 * plan was replaced (`planAliased`); then only its spend is. Reset times at or
 * before `nowMs` count as elapsed (null) on both sides.
 */
export function replayDifferences(original, replayed, { planAliased = false } = {}, nowMs = Date.now()) {
  const diffs = [];
  const status = (r) => r?.usage?.status ?? "missing";
  if (status(original) !== status(replayed)) {
    diffs.push(`status ${status(original)} -> ${status(replayed)}`);
    return diffs;
  }
  const planA = original.usage.planLabel ?? null;
  const planB = replayed.usage.planLabel ?? null;
  if (planAliased ? spendOf(planA) !== spendOf(planB) : planA !== planB) {
    diffs.push("plan label");
  }
  if (status(original) === "ok") {
    const resets = (value) => (value !== null && Date.parse(value) <= nowMs ? null : value);
    const meaning = (result) =>
      result.usage.windows
        .map((w) =>
          JSON.stringify([labelSignature(w.label), w.kind, w.model, w.usedPercent, resets(w.resetsAt), w.cost?.usedUsdCents ?? null, w.cost?.limitUsdCents ?? null]),
        )
        .sort();
    if (JSON.stringify(meaning(original)) !== JSON.stringify(meaning(replayed))) diffs.push("windows");
  }
  return diffs;
}
