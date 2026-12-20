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
};

/**
 * Failure scenarios, served to extra targets that read their key from a 0600
 * key file. Each must surface as a non-ok state, never as a 0% reading.
 */
export const FAILURE_TARGETS = [
  { id: "check-unauthorized", key: KEYS.unauthorized, status: "unauthenticated" },
  { id: "check-server-error", key: KEYS.serverError, status: "error" },
  { id: "check-garbage", key: KEYS.garbage, status: "error" },
  { id: "check-out-of-range", key: KEYS.outOfRange, status: "error" },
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
  assert.equal(result.usage.windows.length, 4);
}

export function verifyFailure(result, expectedStatus, what) {
  assert.equal(result.usage.status, expectedStatus, `${what}: expected ${expectedStatus}`);
  assert.equal("windows" in result.usage, false, `${what}: a failed reading must not carry windows`);
}

/** Throw if any test key appears in the given text. */
export function assertNoKeys(text, keys = Object.values(KEYS)) {
  for (const key of keys) {
    assert.ok(!text.includes(key), "a key leaked into output or logs");
  }
}
