import { describe, expect, it } from "vitest";
import {
  loadFixture,
  recordingSchema,
  sanitizeRecording,
  // @ts-expect-error -- plain ESM tool module without type declarations
} from "../tools/mock-omniroute.mjs";
// @ts-expect-error -- plain ESM tool module without type declarations
import { containsKey, redactKeys } from "../tools/livecheck-scenarios.mjs";

const STATUS = recordingSchema("/v1/me/status");
const QUOTA = recordingSchema("/v1/me/quota/claude");

describe("live check recorder", () => {
  it("keeps the schema's numbers, enums, and timestamps and aliases identifiers", () => {
    const sanitized = sanitizeRecording(
      {
        apiKey: { id: "key-123", name: "alice-work" },
        accountQuotas: [
          {
            provider: "claude",
            connectionId: "conn-9",
            label: "alice@example.org",
            plan: "max_5x",
            reason: "upstream gw01.corp.internal unreachable",
            quotas: { "session (5h)": { usedPercentage: 41, resetAt: "2026-12-20T05:00:00.000Z" } },
          },
        ],
        limits: [{ metric: "usd", window: "daily", scope: { type: "project", value: "acme-secret" }, limit: 10, used: 1 }],
      },
      [],
      STATUS,
    );
    expect(JSON.stringify(sanitized)).not.toMatch(/alice|key-123|conn-9|gw01|corp|acme/u);
    const account = sanitized.accountQuotas[0];
    expect(account.provider).toBe("claude");
    expect(account.plan).toBe("max_5x");
    expect(account.quotas["session (5h)"]).toEqual({ usedPercentage: 41, resetAt: "2026-12-20T05:00:00.000Z" });
    expect(sanitized.limits[0].scope.type).toBe("project");
    expect(sanitized.limits[0].limit).toBe(10);
  });

  it("drops unknown fields, aliases identifiers of any type, and renames unknown windows", () => {
    const sanitized = sanitizeRecording(
      {
        apiKey: { id: 4711, name: "x" },
        customerId: 987654,
        acmeCorpBilling: { tier: "gold" },
        accountQuotas: [
          { provider: "agy", quotas: { "acme-corp-quota": { usedPercentage: 3 }, gemini_session: { usedPercentage: 4 } } },
        ],
      },
      [],
      STATUS,
    );
    const text = JSON.stringify(sanitized);
    expect(text).not.toMatch(/987654|4711|acme/iu);
    expect(Object.keys(sanitized)).toEqual(["apiKey", "accountQuotas"]);
    expect(Object.keys(sanitized.accountQuotas[0].quotas)).toEqual([
      expect.stringMatching(/^window-\d+$/u),
      "gemini_session",
    ]);
  });

  it("keeps known model window labels in quota responses", () => {
    const sanitized = sanitizeRecording(loadFixture("claude-quota.json"), [], QUOTA);
    expect(sanitized.pools[0].accounts[0].modelWindows.windows[0].label).toBe("weekly sonnet (7d)");
    expect(sanitized.pools[0].accounts[0].dimensions[0].window).toBe("7d");
    expect(sanitized.pools[0].id).toMatch(/^redacted-\d+$/u);
  });

  it("refuses a recording that still contains a known key", () => {
    expect(() => sanitizeRecording({ accountQuotas: [{ plan: "plainsecret1234" }] }, ["plainsecret1234"], STATUS)).toThrow(/key/u);
  });

  it("fills fixture timestamps relative to now", () => {
    const now = Date.parse("2026-12-20T00:00:00.000Z");
    const fixture = loadFixture("codex-status.json", now);
    expect(Date.parse(fixture.accountQuotas[0].quotas.weekly.resetAt)).toBeGreaterThan(now);
    expect(JSON.stringify(fixture)).not.toContain("${");
  });
});

describe("live check key detection", () => {
  it("finds keys the plugin reformatted and withholds such text", () => {
    const key = "sk-livecheck-codex-0001";
    expect(containsKey("plan: Sk Livecheck Codex 0001", [key])).toBe(true);
    expect(redactKeys(`token ${key}`, [key])).toBe("token <redacted key>");
    expect(redactKeys("Sk Livecheck Codex 0001", [key])).toMatch(/withheld/u);
    expect(containsKey("Codex (OmniRoute) 32%", [key])).toBe(false);
  });
});
