import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { z } from "zod";

import { OmniRouteUsageAdapter } from "../src/adapters/omniroute.js";
import {
  omniRouteQuotaResponseSchema,
  omniRouteStatusResponseSchema,
} from "../src/adapters/omniroute-schemas.js";
import type { GatewayKeyTarget } from "../src/adapters/types.js";
// @ts-expect-error -- plain ESM tool without type declarations
import { loadFixture, startMockOmniRoute } from "../tools/mock-omniroute.mjs";
import {
  assertPublishable,
  createAliasTable,
  KNOWN_WINDOW,
  QUOTA_SCHEMA,
  recordingSchema,
  sanitizeRecording,
  STATUS_SCHEMA,
  // @ts-expect-error -- plain ESM tool without type declarations
} from "../tools/recording-sanitizer.mjs";
// @ts-expect-error -- plain ESM tool without type declarations
import { replayShape } from "../tools/replay-recording.mjs";

type Spec = { kind: string; fields?: Record<string, Spec>; item?: Spec };

/** Field tree of a zod schema: object keys, recursing through wrappers. */
function zodTree(schema: z.ZodType): unknown {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const def = (schema as any)._zod.def;
  switch (def.type) {
    case "optional":
    case "nullable":
    case "default":
      return zodTree(def.innerType);
    case "pipe":
      return zodTree(def.in);
    case "array":
      return { array: zodTree(def.element) };
    case "record":
      return { windows: zodTree(def.valueType) };
    case "object":
      return Object.fromEntries(
        Object.entries(def.shape as Record<string, z.ZodType>).map(([k, v]) => [k, zodTree(v)]),
      );
    default:
      return "leaf";
  }
}

/** The same tree for a recorder schema. */
function specTree(spec: Spec): unknown {
  switch (spec.kind) {
    case "object":
      return Object.fromEntries(Object.entries(spec.fields!).map(([k, v]) => [k, specTree(v)]));
    case "array":
      return { array: specTree(spec.item!) };
    case "windows":
      return { windows: specTree(spec.item!) };
    default:
      return "leaf";
  }
}

const NOW_MS = Date.parse("2026-12-17T22:00:00.000Z");
const KEY = "sk-recorder-test-key-1234";
const tempDirs: string[] = [];
afterEach(() => {
  for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
});

function target(providerId: string, hint: string): GatewayKeyTarget {
  return {
    id: `omniroute:${providerId}`,
    adapter: "omniroute",
    providerId,
    gatewayProviderHint: hint,
    label: providerId,
    baseUrl: "https://gateway.example.com",
    apiKey: KEY,
  };
}

async function collect(t: GatewayKeyTarget, status: unknown, quota?: unknown) {
  const adapter = new OmniRouteUsageAdapter({
    fetchImpl: async (input) => {
      const url = String(input);
      if (url.endsWith("/v1/me/status")) return Response.json(status);
      if (quota !== undefined && url.includes("/v1/me/quota/")) return Response.json(quota);
      return new Response("Not Found", { status: 404 });
    },
  });
  return adapter.collect(t, { refresh: true, signal: new AbortController().signal, nowMs: NOW_MS });
}

/** A status response with private values, as a real gateway might send it. */
function privateStatus() {
  const status = loadFixture("codex-status.json", NOW_MS);
  status.generatedAt = "2026-12-17T21:59:00.000Z";
  status.apiKey = { id: "64ed222b-3be7-40d0-ac0e-8a75e5abc6f7", name: "acme-prod-codex" };
  status.accountQuotas[0].label = "ja***@acme.example";
  status.accountQuotas[0].connectionId = "conn-4711-acme";
  status.accountQuotas[0].quotas.spark_session = { usedPercentage: 7, resetAt: new Date(NOW_MS + 3600_000).toISOString() };
  status.accountQuotas[0].quotas.spark_weekly = { usedPercentage: 9, resetAt: new Date(NOW_MS + 86400_000).toISOString() };
  status.accountQuotas[0].quotas.code_review_weekly = { usedPercentage: 3, resetAt: new Date(NOW_MS + 86400_000).toISOString() };
  status.limits[0].id = "limit-acme-42";
  status.limits[0].internalNote = "acme cost center 42";
  return status;
}

describe("recording schemas mirror the adapter's", () => {
  it("lists exactly the fields of src/adapters/omniroute-schemas.ts", () => {
    expect(specTree(STATUS_SCHEMA)).toEqual(zodTree(omniRouteStatusResponseSchema));
    expect(specTree(QUOTA_SCHEMA)).toEqual(zodTree(omniRouteQuotaResponseSchema));
    expect(recordingSchema("/v1/me/status")).toBe(STATUS_SCHEMA);
    expect(recordingSchema("/v1/me/quota/claude")).toBe(QUOTA_SCHEMA);
    expect(recordingSchema("/v1/me/usage")).toBeNull();
  });
});

describe("sanitizeRecording", () => {
  it("drops unknown fields and aliases identifiers and free text of any type", () => {
    const out = sanitizeRecording(privateStatus(), { secrets: [KEY] });
    const text = JSON.stringify(out);
    expect(out.generatedAt).toBeUndefined();
    expect(out.limits[0].internalNote).toBeUndefined();
    expect(out.apiKey).toEqual({ id: "key-1", name: "key-2" });
    expect(out.accountQuotas[0].label).toBe("account-1");
    expect(out.accountQuotas[0].connectionId).toBe("conn-1");
    // Numbers in identifier fields are aliased too.
    const numeric = sanitizeRecording({ apiKey: { id: 4711 } }, { secrets: [KEY] });
    expect(numeric.apiKey.id).toBe(1);
    expect(out.limits[0].id).toBe("limit-1");
    expect(out.accountQuotas[0].plan).toBe("prolite");
    for (const value of ["acme", "64ed222b", "4711", "ja***"]) expect(text).not.toContain(value);
  });

  it("keeps only listed enum values and public window names", () => {
    const status = loadFixture("codex-status.json", NOW_MS);
    status.accountQuotas[0].plan = "acme_enterprise_2026";
    status.accountQuotas[0].provider = "acme-proxy";
    status.accountQuotas[0].reason = "upstream says: acme quota team 7";
    status.accountQuotas[0].quotas["weekly acme-model-17 (7d)"] = { usedPercentage: 1 };
    status.accountQuotas[0].quotas["claude-sonnet-4-5"] = { usedPercentage: 2 };
    status.accountQuotas[0].quotas["claude-sonnet-4512"] = { usedPercentage: 3 };
    status.limits[0].source = "acme_policy";
    const out = sanitizeRecording(status, { secrets: [KEY] });
    expect(out.accountQuotas[0].plan).toBe("plan-1");
    expect(out.accountQuotas[0].provider).toBe("provider-1");
    expect(out.accountQuotas[0].reason).toBe("reason-1");
    expect(Object.keys(out.accountQuotas[0].quotas).sort()).toEqual(
      ["claude-sonnet-4-5", "code_review", "weekly", "window-1", "window-2"].sort(),
    );
    expect(out.limits[0].source).toBe("source-1");
    expect(JSON.stringify(out)).not.toMatch(/acme|4512/u);
  });

  it("keeps the public window names the adapter maps", () => {
    for (const name of [
      "session",
      "weekly (7d)",
      "weekly sonnet (7d)",
      "gemini_weekly",
      "claude_gpt_session",
      "code_review_5h",
      "spark_session",
      "spark_weekly",
      "reserve_weekly",
      "claude-opus-4-1-thinking",
    ]) {
      expect(KNOWN_WINDOW.test(name), name).toBe(true);
    }
    for (const name of ["acme_weekly", "weekly 2026 (7d)", "claude-sonnet-123", "spark_acme"]) {
      expect(KNOWN_WINDOW.test(name), name).toBe(false);
    }
  });

  it("gives a value one alias across /status and /quota in one run", () => {
    const aliases = createAliasTable();
    const status = loadFixture("claude-status.json", NOW_MS);
    status.accountQuotas[0].connectionId = "conn-acme-claude";
    const quota = loadFixture("claude-quota.json", NOW_MS);
    quota.pools[0].accounts[0].connectionId = "conn-acme-claude";
    const s = sanitizeRecording(status, { secrets: [KEY], aliases });
    const q = sanitizeRecording(quota, { secrets: [KEY], schema: QUOTA_SCHEMA, aliases });
    expect(s.accountQuotas[0].connectionId).toBe("conn-1");
    expect(q.pools[0].accounts[0].connectionId).toBe("conn-1");
    expect(q.provider).toBeUndefined();
  });

  it("refuses a recording whose kept values equal a key", () => {
    const status = loadFixture("codex-status.json", NOW_MS);
    status.accountQuotas[0].plan = "ENTERPRISE";
    expect(() => sanitizeRecording(status, { secrets: ["enterprise"] })).toThrow(
      "recording still contains a key",
    );
    expect(() => assertPublishable('{"a":"Gateway.Example.com"}', [KEY], ["gateway.example.com"])).toThrow(
      "host name",
    );
    expect(() => assertPublishable('{"a":"sk-live-abcdefgh"}', [KEY])).toThrow("token-like");
    expect(() => assertPublishable('{"a":"x@y.example"}', [KEY])).toThrow("e-mail");
  });
});

describe("recordings replay the same windows", () => {
  const cases = [
    ["codex", "codex", () => [privateStatus(), undefined]],
    [
      "claude-code",
      "claude",
      () => [loadFixture("claude-status.json", NOW_MS), loadFixture("claude-quota.json", NOW_MS)],
    ],
    ["acp-antigravity", "agy", () => [loadFixture("agy-status.json", NOW_MS), undefined]],
  ] as const;

  it.each(cases)("%s", async (providerId, hint, load) => {
    const [status, quota] = load();
    const aliases = createAliasTable();
    const recordedStatus = sanitizeRecording(status, { secrets: [KEY], aliases });
    const recordedQuota =
      quota === undefined
        ? undefined
        : sanitizeRecording(quota, { secrets: [KEY], schema: QUOTA_SCHEMA, aliases });
    const t = target(providerId, hint);
    const original = await collect(t, status, quota);
    const replayed = await collect(t, recordedStatus, recordedQuota);
    expect(original.usage.status).toBe("ok");
    expect(replayShape(replayed)).toEqual(replayShape(original));
    // Public window names only: the windows are identical, except ids derived
    // from aliased identifiers (a limit's id).
    const withoutIds = (r: typeof original) =>
      r.usage.status === "ok" ? r.usage.windows.map(({ id: _id, ...w }) => w) : r;
    expect(withoutIds(replayed)).toEqual(withoutIds(original));
    expect(replayed.usage.planLabel).toBe(original.usage.planLabel);
  });
});

describe("recording through the proxy", () => {
  async function withUpstream(
    statusBody: unknown,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    run: (proxy: any, dir: string) => Promise<void>,
    key = KEY,
  ) {
    const upstream = await startMockOmniRoute({ routes: { [key]: { status: { body: statusBody } } } });
    const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "recording-")), "out");
    tempDirs.push(path.dirname(dir));
    const proxy = await startMockOmniRoute({
      upstream: upstream.baseUrl,
      secrets: [key],
      recordDir: dir,
      recordNames: new Map([[key, "codex"]]),
    });
    try {
      await run(proxy, dir);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  }
  const get = (proxy: { baseUrl: string }, key = KEY) =>
    fetch(`${proxy.baseUrl}/v1/me/status`, { headers: { authorization: `Bearer ${key}` } });

  it("writes a sanitized 0600 file", async () => {
    await withUpstream(privateStatus(), async (proxy, dir) => {
      expect((await get(proxy)).status).toBe(200);
      expect(proxy.recordErrors).toEqual([]);
      expect(proxy.recorded).toEqual([{ key: KEY, url: "/v1/me/status", file: "codex-status.json" }]);
      const file = path.join(dir, "codex-status.json");
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(file, "utf8")).not.toMatch(/acme|sk-/u);
      expect(fs.readdirSync(dir)).toEqual(["codex-status.json"]);
    });
  });

  it("writes nothing and reports a refused recording", async () => {
    // A key equal to a public value the recorder keeps: refused, not written.
    const status = loadFixture("codex-status.json", NOW_MS);
    status.accountQuotas[0].plan = "ENTERPRISE";
    await withUpstream(
      status,
      async (proxy, dir) => {
        expect((await get(proxy, "enterprise")).status).toBe(200);
        expect(proxy.recorded).toEqual([]);
        expect(proxy.recordErrors).toEqual(["/v1/me/status: recording still contains a key"]);
        expect(fs.existsSync(dir) ? fs.readdirSync(dir) : []).toEqual([]);
      },
      "enterprise",
    );
  });

  it("aliases a key echoed in a window name", async () => {
    const status = loadFixture("codex-status.json", NOW_MS);
    status.accountQuotas[0].quotas = { [`weekly ${KEY}`]: { usedPercentage: 5 } };
    await withUpstream(status, async (proxy, dir) => {
      expect((await get(proxy)).status).toBe(200);
      expect(proxy.recordErrors).toEqual([]);
      const text = fs.readFileSync(path.join(dir, "codex-status.json"), "utf8");
      expect(text).toContain('"window-1"');
      expect(text).not.toMatch(/sk-|recorder/u);
    });
  });
});
