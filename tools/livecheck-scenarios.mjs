/**
 * Scenarios shared by both live checks: the test keys, how the test gateway
 * answers each of them, and what the plugin must report for each resource.
 */
import assert from "node:assert/strict";

/** Test-only keys. They never reach a real gateway. */
export const KEYS = {
  codex: "sk-livecheck-codex-0001",
  claude: "sk-livecheck-claude-0002",
  antigravity: "sk-livecheck-agy-0003",
  unauthorized: "sk-livecheck-unauthorized-0004",
  serverError: "sk-livecheck-server-error-0005",
  garbage: "sk-livecheck-garbage-0006",
  outOfRange: "sk-livecheck-out-of-range-0007",
  inRange: "sk-livecheck-in-range-0008",
};

/** How the test gateway answers each key. */
export const ROUTES = {
  [KEYS.codex]: {
    status: { fixture: "codex-status.json" },
    quota: { codex: { http: 404 } },
  },
  [KEYS.claude]: {
    status: { fixture: "claude-status.json" },
    quota: { claude: { fixture: "claude-quota.json" } },
  },
  [KEYS.antigravity]: { status: { fixture: "agy-status.json" } },
  [KEYS.unauthorized]: { status: { http: 401 } },
  [KEYS.serverError]: { status: { http: 500 } },
  [KEYS.garbage]: { status: { raw: "<html>not json</html>" } },
  [KEYS.outOfRange]: { status: { fixture: "out-of-range-status.json" } },
  [KEYS.inRange]: { status: { fixture: "in-range-status.json" } },
};

const AGY = { providerId: "acp-antigravity", gatewayProviderHint: "agy" };
const CODEX = { providerId: "codex", gatewayProviderHint: "codex" };

/**
 * Extra targets that read their key from a 0600 key file. Each declares the
 * provider its fixture is for, so a check fails only for the reason it names.
 */
export const KEY_FILE_TARGETS = [
  { id: "check-unauthorized", key: KEYS.unauthorized, ...CODEX, expect: { status: "unauthenticated" } },
  { id: "check-server-error", key: KEYS.serverError, ...CODEX, expect: { status: "error", message: /HTTP 500/u } },
  { id: "check-garbage", key: KEYS.garbage, ...CODEX, expect: { status: "error", message: /non-JSON/u } },
  {
    id: "check-out-of-range",
    key: KEYS.outOfRange,
    ...AGY,
    expect: { status: "error", message: /unexpected .*payload/u },
  },
  // Same payload with a valid remaining share: proves the check above fails
  // because of the out-of-range value and nothing else.
  { id: "check-in-range", key: KEYS.inRange, ...AGY, expect: { status: "ok", usedPercent: 45 } },
];

function window(result, predicate, what) {
  assert.equal(result.usage.status, "ok", `${what}: expected status ok`);
  const found = result.usage.windows.find(predicate);
  assert.ok(found, `${what}: window not found`);
  return found;
}

export function verifyCodex(result) {
  assert.equal(result.usage.status, "ok");
  assert.equal(result.usage.plan, null);
  assert.equal(result.usage.accountEmail, null);
  assert.equal(result.usage.planLabel, "Prolite · 7d $0.26");
  assert.equal(window(result, (w) => w.kind === "weekly" && w.model === null, "codex weekly").usedPercent, 32);
  assert.equal(
    window(result, (w) => w.model === "Code Review", "codex code review").resetsAt,
    null,
    "a past resetsAt must be normalized to null",
  );
  assert.deepEqual(window(result, (w) => w.cost !== null, "codex budget").cost, {
    usedUsdCents: 26,
    limitUsdCents: 1000,
  });
}

export function verifyClaude(result) {
  assert.equal(result.usage.status, "ok");
  assert.equal(result.usage.planLabel, "Max 5x · 7d $1.42");
  assert.equal(window(result, (w) => w.label === "Share 7d", "claude share").usedPercent, 50);
  assert.equal(window(result, (w) => w.model === "Sonnet", "claude sonnet").usedPercent, 18);
}

export function verifyAntigravity(result) {
  assert.equal(result.usage.status, "ok");
  assert.equal(result.usage.planLabel, "Ultra · 7d $0.75");
  const windows = result.usage.windows
    .map((w) => `${w.kind}/${w.model}/${w.usedPercent}`)
    .sort();
  assert.deepEqual(windows, [
    "five-hour/Claude/GPT/52",
    "five-hour/Gemini/15",
    "weekly/Claude/GPT/61",
    "weekly/Gemini/28",
  ]);
}

/** Check a key-file target against its `expect`. */
export function verifyKeyFileTarget(result, target) {
  const { expect } = target;
  assert.equal(result.usage.status, expect.status, `${target.id}: expected ${expect.status}`);
  if (expect.status === "ok") {
    assert.deepEqual(
      result.usage.windows.map((w) => w.usedPercent),
      [expect.usedPercent],
      `${target.id}: expected one window at ${expect.usedPercent}%`,
    );
    return;
  }
  assert.equal("windows" in result.usage, false, `${target.id}: a failed reading must not carry windows`);
  if (expect.message) {
    assert.match(result.usage.message ?? "", expect.message, `${target.id}: unexpected error message`);
  }
}

/** Letters and digits only, lower case: catches keys the plugin reformatted. */
const normalize = (text) => String(text).toLowerCase().replace(/[^a-z0-9]+/gu, "");

/** True when `text` contains a key verbatim or reformatted (case, separators). */
export function containsKey(text, keys = Object.values(KEYS)) {
  const flat = normalize(text);
  return keys.some((key) => {
    if (!key) return false;
    if (String(text).includes(key)) return true;
    // A key of punctuation only normalizes to nothing: exact match only.
    const normalized = normalize(key);
    return normalized.length > 0 && flat.includes(normalized);
  });
}

/**
 * Make text safe to print: replace verbatim keys, and withhold the whole text
 * when a key is still present in another form.
 */
export function redactKeys(text, keys = Object.values(KEYS)) {
  let out = String(text);
  for (const key of keys) {
    if (key) out = out.replaceAll(key, "<redacted key>");
  }
  return containsKey(out, keys) ? "<withheld: the text contains a key>" : out;
}

/** Throw if any key appears in the given text, verbatim or reformatted. The message never contains it. */
export function assertNoKeys(text, keys = Object.values(KEYS), where = "output or logs") {
  if (containsKey(text, keys)) throw new Error(`a key leaked into ${where}`);
}
