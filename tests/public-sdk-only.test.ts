import path from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { experimental_scanPublicSdkOnly } from "@get-bb/plugin-sdk/testing";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** Headless Chrome for tools/repo-images.mjs, a development dependency; the production check below keeps it out of src/. */
const SCREENSHOT_TOOL = /^playwright-core$/u;

describe("public SDK boundary", () => {
  it("uses only public @get-bb/plugin-sdk entrypoints and no private @bb/* packages", () => {
    const report = experimental_scanPublicSdkOnly(packageRoot, {
      allow: [/^vitest\/config$/u, /^@get-bb\/plugin-sdk\/testing$/u, SCREENSHOT_TOOL],
    });

    expect(report.privateDependencies).toEqual([]);
    expect(report.violations).toEqual([]);

    // Ensure production server code does not import test-only entrypoints either
    const strictReport = experimental_scanPublicSdkOnly(packageRoot);
    const productionViolations = strictReport.violations.filter(
      (violation) =>
        violation.file === "server.ts" || violation.file.startsWith("src/"),
    );
    expect(productionViolations).toEqual([]);
  });
});
