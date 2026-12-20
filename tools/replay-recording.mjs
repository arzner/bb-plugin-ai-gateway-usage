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

/** The plan part of a plan label, without the spend. */
function planPartOf(planLabel) {
  const spend = spendOf(planLabel);
  const plan = spend === null ? (planLabel ?? "") : (planLabel ?? "").slice(0, -spend.length).replace(/ · $/u, "");
  return plan;
}

function slugify(value) {
  const slug = value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "");
  return slug.length > 0 ? slug : "item";
}

const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");

/**
 * Map a replayed text back to the original's values in one pass: every alias
 * (`pool-x1`, 9001, …) becomes the raw value it replaced; in ids also its slug
 * form (`pool_x1` -> the raw value's slug), and an alias as is (slots go into
 * ids unchanged). Aliases never equal or occur in any value of the run
 * (createAliasTable), so nothing else is touched, and a restored value is
 * never replaced again.
 */
function unalias(text, reverse, isId) {
  if (typeof text !== "string" || reverse.size === 0) return text;
  const map = new Map();
  for (const [alias, raw] of reverse) {
    map.set(alias.toLowerCase(), raw);
    if (isId && !/^\d+$/u.test(alias)) map.set(slugify(alias), slugify(raw));
  }
  const forms = [...map.keys()].sort((a, b) => b.length - a.length);
  const pattern = new RegExp(
    forms.map((form) => (/^\d+$/u.test(form) ? `(?<![0-9])${escape(form)}(?![0-9])` : escape(form))).join("|"),
    "giu",
  );
  return text.replace(pattern, (match) => map.get(match.toLowerCase()) ?? match);
}

/** Letters and digits only, lowercased. */
const plain = (text) => text.toLowerCase().replace(/[^a-z0-9]+/gu, "");

/** Whether a shown plan name is one of the run's aliases, however formatted (`Plan X1`). */
function isAliasedPlan(plan, reverse) {
  if (!plan) return false;
  return [...reverse.keys()].some((alias) => plain(alias) === plain(plan));
}

/**
 * Differences between an original reading and its replay.
 *
 * The replay's aliases are first mapped back to the raw values they replaced
 * (`reverse`: alias -> raw, from the run's alias table); then the status and
 * every window (id, label, kind, model, percentage, reset, cost) must be
 * exactly the same, as a multiset. The plan label must be the same unless the
 * replay shows an aliased plan; then only its spend is compared. Reset times
 * at or before `nowMs` count as elapsed (null) on both sides.
 */
export function replayDifferences(original, replayed, reverse = new Map(), nowMs = Date.now()) {
  const diffs = [];
  const status = (r) => r?.usage?.status ?? "missing";
  if (status(original) !== status(replayed)) {
    diffs.push(`status ${status(original)} -> ${status(replayed)}`);
    return diffs;
  }
  const planA = original.usage.planLabel ?? null;
  const planB = replayed.usage.planLabel ?? null;
  if (isAliasedPlan(planPartOf(planB), reverse) ? spendOf(planA) !== spendOf(planB) : planA !== planB) {
    diffs.push("plan label");
  }
  if (status(original) === "ok") {
    const resets = (value) => (value !== null && Date.parse(value) <= nowMs ? null : value);
    const windows = (result, map) =>
      result.usage.windows
        .map((w) =>
          JSON.stringify({
            ...w,
            id: map ? unalias(w.id, reverse, true) : w.id,
            label: map ? unalias(w.label, reverse, false) : w.label,
            model: map ? unalias(w.model, reverse, false) : w.model,
            resetsAt: resets(w.resetsAt),
          }),
        )
        .sort();
    if (JSON.stringify(windows(original, false)) !== JSON.stringify(windows(replayed, true))) diffs.push("windows");
  }
  return diffs;
}
