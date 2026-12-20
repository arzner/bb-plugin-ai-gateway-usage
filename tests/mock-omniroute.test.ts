import { describe, expect, it } from "vitest";
// @ts-expect-error -- plain ESM tool module without type declarations
import { loadFixture, sanitizeRecording } from "../tools/mock-omniroute.mjs";

describe("live check recorder", () => {
  it("replaces identifying values, URLs, e-mails, and token-like strings", () => {
    const sanitized = sanitizeRecording(
      {
        apiKey: { id: "key-123", name: "alice-work" },
        accountQuotas: [
          {
            provider: "claude",
            connectionId: "conn-9",
            label: "alice@example.org",
            plan: "max_5x",
            note: "token sk-abcdefghijkl",
            dashboard: "https://internal.gateway.local/x",
            quotas: { weekly: { usedPercentage: 41 } },
          },
        ],
      },
      ["sk-real-key-value"],
    );
    const text = JSON.stringify(sanitized);
    expect(text).not.toMatch(/alice|key-123|conn-9|sk-abc|internal\.gateway/u);
    expect(sanitized.accountQuotas[0].provider).toBe("claude");
    expect(sanitized.accountQuotas[0].plan).toBe("max_5x");
    expect(sanitized.accountQuotas[0].quotas.weekly.usedPercentage).toBe(41);
    expect(sanitized.accountQuotas[0].dashboard).toMatch(/^redacted-\d+$/u);
  });

  it("keeps only allowlisted enum values and window names (review findings)", () => {
    const sanitized = sanitizeRecording(
      {
        limits: [{ metric: "usd", window: "daily", scope: { type: "project", value: "acme-secret-project" } }],
        pools: [{ ref: "pool-team-blue", weight: 50 }],
        accountQuotas: [
          {
            provider: "agy",
            reason: "upstream gw01.corp.internal unreachable",
            quotas: {
              "session (5h)": { usedPercentage: 1, resetAt: "2026-12-20T05:00:00.000Z" },
              "claude-sonnet-4.5": { usedPercentage: 2 },
              "build.corp.example": { usedPercentage: 3 },
            },
          },
        ],
      },
      [],
    );
    const text = JSON.stringify(sanitized);
    expect(text).not.toMatch(/acme|team-blue|gw01|corp/u);
    expect(sanitized.limits[0].scope.type).toBe("project");
    const quotas = sanitized.accountQuotas[0].quotas;
    expect(Object.keys(quotas).slice(0, 2)).toEqual(["session (5h)", "claude-sonnet-4.5"]);
    expect(quotas["session (5h)"].resetAt).toBe("2026-12-20T05:00:00.000Z");
  });

  it("refuses a recording that still contains a known key without a token prefix", () => {
    expect(() =>
      sanitizeRecording({ plan: "max plainsecret1234" }, ["plainsecret1234"]),
    ).toThrow(/key/u);
  });

  it("fills fixture timestamps relative to now", () => {
    const now = Date.parse("2026-12-20T00:00:00.000Z");
    const fixture = loadFixture("codex-status.json", now);
    const weekly = fixture.accountQuotas[0].quotas.weekly;
    expect(Date.parse(weekly.resetAt)).toBeGreaterThan(now);
    expect(JSON.stringify(fixture)).not.toContain("${");
  });
});
