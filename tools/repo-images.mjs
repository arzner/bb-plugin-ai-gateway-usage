#!/usr/bin/env node
/**
 * Captures the marketplace screenshots and the repository images from the
 * THROWAWAY bb that `npm run livecheck:bb -- --keep` left running, never
 * from any other bb:
 *
 *   screenshots/provider-usage.png   the Provider usage card, all accounts: Codex, Claude Code, Antigravity through AI Gateway
 *   screenshots/quota-shares.png     the Claude Code tab: subscription windows, Quota Share slices and the key's 7d spend
 *   screenshots/failed-readings.png  a revoked key and a gateway error shown as such, never as 0%
 *   screenshots/plugin-settings.png  the plugin's settings: https://gateway.example.com and masked keys
 *   docs/hero.png                    README header: the card of each provider tab, at 2x
 *   docs/social-preview.png          1280x640: the plugin's icon and name and the same cards (GitHub social preview)
 *
 * Usage (docs/RELEASE.md):
 *
 *   npm run livecheck:bb -- --keep   # leaves a throwaway bb on port 39906 and livecheck-report/kept-bb.json
 *   npm run repo-images
 *
 *   --marker <file>   the live check's marker (default: livecheck-report/kept-bb.json)
 *   --base <url>      optional; must be the marker's bb (ports 38885-38887 are refused)
 *   --shots <dir>     marketplace screenshots (default: screenshots)
 *   --docs <dir>      hero and social preview (default: docs)
 *   --chrome <path>   Chrome or Chromium (default: $CHROME_PATH or /usr/bin/google-chrome)
 *
 * Which bb: the marker (0600, owned by you) names the bb's port, its work and
 * data directories and a random nonce. The data directory must name that
 * port in bb-app-runtime.json with a running pid. Before anything that
 * writes, the bb must list exactly one project, the demo project named after
 * that nonce whose checkout is the marker's demo directory, and the data
 * directory's host id among its machines. The bb CLI (as its server) and
 * Chrome (as its only proxy, loopback and WebSockets included) reach bb only
 * through a loopback guard proxy that forwards to that one port and refuses
 * every redirect; service workers are blocked. Remote-browser variables
 * (SELENIUM_REMOTE_URL, ...) and NODE_USE_ENV_PROXY are refused before
 * anything runs.
 *
 * What it changes there, so the images hold no private data: the machine is
 * renamed to "workstation", the demo project's threads are archived, and the
 * plugin reads a local demo gateway (neutral fixtures, random demo keys that
 * are only ever shown masked), with local discovery off and no extra
 * targets, then points at https://gateway.example.com. A text preflight runs
 * on every frame, just before and just after it is captured: the page title,
 * text, input values, placeholders and title/alt/aria-label attributes must
 * not hold the machine's or user's name, the home directory, the git
 * identity, a temporary path, the proxy's or demo gateway's address, a key
 * or "livecheck". It reads text, not pixels: look at every image before
 * committing it.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir, hostname, tmpdir, userInfo } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { dataDirIdentity, holdsHost, holdsKeptProject, KEPT_MARKER, ownDirectory, readKeptMarker } from "./kept-bb.mjs";
import { KEYS } from "./livecheck-scenarios.mjs";
import { allowListed, checkBase, findPrivate, privateValues, proxyVariables, remoteBrowserVariables } from "./repo-images/checks.mjs";
import { portInUse, run, stopChildren } from "./repo-images/children.mjs";
import { startDemoGateway } from "./repo-images/demo-gateway.mjs";
import { preflight, startGuardProxy } from "./repo-images/guard-proxy.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ID = "ai-gateway-usage";
const SHOWN_BASE_URL = "https://gateway.example.com";
const MACHINE_NAME = "workstation";
/** 1152x720 at 1.25x: 1440x900 PNGs with bb's small sidebar text readable. */
const VIEWPORT = { width: 1152, height: 720 };
const SCALE = 1.25;
/** The provider tabs of the card, as bb names them, in its order. */
const TABS = ["Codex", "Claude Code", "Antigravity"];

const { values } = parseArgs({
  options: {
    marker: { type: "string", default: join(ROOT, "livecheck-report", KEPT_MARKER) },
    base: { type: "string" },
    shots: { type: "string", default: join(ROOT, "screenshots") },
    docs: { type: "string", default: join(ROOT, "docs") },
    chrome: { type: "string", default: process.env.CHROME_PATH ?? "/usr/bin/google-chrome" },
  },
});

const log = (line) => console.log(`[repo-images] ${line}`);

// Playwright would drive a remote browser instead of our isolated local one.
// Refused before anything else; removed as well, before Playwright is loaded.
const remote = remoteBrowserVariables(process.env);
for (const name of remote) delete process.env[name];
if (remote.length > 0) {
  console.error(`[repo-images] refusing to run with ${remote.join(", ")} set: Playwright would use a remote browser`);
  process.exit(1);
}
// NODE_USE_ENV_PROXY takes effect when Node starts, so removing it now would
// not undo it: refused. Proxy variables are removed before any network call;
// our own connections use explicit direct agents anyway.
if (process.env.NODE_USE_ENV_PROXY !== undefined) {
  console.error("[repo-images] refusing to run with NODE_USE_ENV_PROXY set: Node would send its requests through a proxy");
  process.exit(1);
}
const proxied = proxyVariables(process.env);
for (const name of proxied) delete process.env[name];
if (proxied.length > 0) log(`ignoring ${proxied.join(", ")}: repo-images talks only to the local bb, directly`);
const shown = (path) => (path.startsWith(ROOT + "/") ? path.slice(ROOT.length + 1) : path);

// Everything the run starts; cleanup() ends all of it, on every exit path.
let work = null;
let gateway = null;
let proxy = null;
let browser = null;
let needles = [];
const blocked = new Set();
/** Exit code of a signal that ended the run, once one arrived. */
let signalled = null;

let cleaning = null;
function cleanup() {
  cleaning ??= (async () => {
    await stopChildren().catch(() => {});
    await browser?.close().catch(() => {});
    await proxy?.close().catch(() => {});
    await gateway?.close().catch(() => {});
    if (work !== null) rmSync(work, { recursive: true, force: true });
  })();
  return cleaning;
}

for (const [signal, code] of [["SIGINT", 130], ["SIGTERM", 143], ["SIGHUP", 129]]) {
  process.on(signal, () => {
    if (signalled !== null) return;
    signalled = code;
    log(`${signal}: stopping`);
    void cleanup().finally(() => process.exit(code));
  });
}

/** The isolated environment of the CLI and Chrome: allow-listed variables and the run's empty HOME. */
function isolated(home) {
  return {
    ...allowListed(process.env),
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    XDG_DATA_HOME: join(home, ".local", "share"),
    XDG_STATE_HOME: join(home, ".local", "state"),
    XDG_CACHE_HOME: join(home, ".cache"),
  };
}

function gitIdentity() {
  return ["user.name", "user.email"].flatMap((key) => {
    try {
      return [execFileSync("git", ["config", "--get", key], { cwd: ROOT, encoding: "utf8" }).trim()];
    } catch {
      return [];
    }
  });
}

/** In the page: everything a frame can say in text. */
function frameText() {
  const parts = [document.title, document.body.innerText];
  for (const element of document.querySelectorAll("input, textarea")) parts.push(element.value);
  for (const element of document.querySelectorAll("[placeholder], [title], [alt], [aria-label]")) {
    for (const name of ["placeholder", "title", "alt", "aria-label"]) parts.push(element.getAttribute(name) ?? "");
  }
  return parts.join("\n");
}

async function preflightText(page, image, when) {
  const found = findPrivate(await page.evaluate(frameText), needles);
  if (found.length > 0) {
    throw new Error(`${shown(image)}: the text preflight ${when} the capture found ${found.length} private value(s); nothing written`);
  }
}

/**
 * One frame: settle (pointer away, then a pause), text preflight, capture,
 * the same preflight again, and only then the file (unless `path` is null:
 * a frame for the hero and social preview only).
 */
async function shoot(page, path, label, options = {}) {
  await page.mouse.move(VIEWPORT.width - 2, VIEWPORT.height - 2);
  await page.waitForTimeout(800);
  await preflightText(page, label, "before");
  const png = await page.screenshot(options.clip ? { clip: options.clip } : {});
  await preflightText(page, label, "after");
  if (path !== null) {
    writeFileSync(path, png);
    log(`${shown(path)} (${(png.length / 1024).toFixed(0)} KB)`);
  }
  return png;
}

async function main() {
  work = mkdtempSync(join(tmpdir(), "bb-aigw-repo-images-"));
  const home = join(work, "home");
  mkdirSync(home, { mode: 0o700 });

  // 1. Which bb: the marker, then the bb's own answer, before any write.
  const marker = readKeptMarker(values.marker);
  const { origin: base, port } = checkBase(marker.base);
  if (values.base !== undefined && checkBase(values.base).origin !== base) {
    throw new Error(`--base ${values.base} is not the marker's bb (${base})`);
  }
  for (const dir of [marker.work, marker.dataDir, marker.project.path]) {
    if (!ownDirectory(dir)) throw new Error(`${dir} from the marker is not a directory of yours; was the kept bb stopped?`);
  }
  const identity = dataDirIdentity(marker.dataDir, base);
  if (!(await portInUse(port))) throw new Error(`nothing listens on ${base}; was the kept bb stopped?`);
  await preflight(base);
  proxy = await startGuardProxy(port);
  const viaProxy = proxy.origin;
  const cliEnv = { ...isolated(home), BB_SERVER_URL: viaProxy, BB_CLI_ERROR_LOG: "0" };
  const cli = async (args) => {
    const result = await run(process.execPath, [join(marker.app, "dist", "bb.js"), ...args], cliEnv, 60_000);
    if (result.code !== 0) {
      throw new Error(
        `bb ${args.slice(0, 3).join(" ")} failed (${result.code}): ${(result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ")}`,
      );
    }
    return result.stdout;
  };
  const cliJson = async (args) => JSON.parse(await cli([...args, "--json"]));

  // Exactly the nonce demo project, nothing else: any other project is someone's work.
  const projects = await cliJson(["project", "list"]);
  if (!Array.isArray(projects) || projects.length !== 1 || !holdsKeptProject(projects, marker)) {
    throw new Error(
      `${base} does not list exactly the marker's demo project ${marker.project.name} at ${marker.project.path}` +
        ` (${Array.isArray(projects) ? `${projects.length} project(s)` : "no project list"}): not the bb that npm run livecheck:bb -- --keep left running`,
    );
  }
  const projectId = projects[0].id;
  if (typeof projectId !== "string" || projectId === "") throw new Error("the demo project has no id");
  const machines = await cliJson(["machine", "list"]);
  if (!holdsHost(machines, identity.hostId)) {
    throw new Error(`${base} does not run on the marker's data directory (its machines do not include that directory's host id)`);
  }
  if (proxy.refused.length > 0) throw new Error(`the bb answered with redirects: ${proxy.refused.join("; ")}`);
  log(`${base} is the kept live check bb (nonce, demo project and data directory match)`);

  // 2. Prepare it.
  gateway = await startDemoGateway();
  needles = privateValues([
    hostname(),
    userInfo().username,
    homedir(),
    ...gitIdentity(),
    tmpdir(),
    "/tmp/",
    marker.work,
    "livecheck",
    new URL(gateway.baseUrl).host,
    new URL(viaProxy).host,
    ...Object.values(gateway.keys),
    ...Object.values(KEYS),
  ]);
  for (const [index, machine] of machines.entries()) {
    const name = index === 0 ? MACHINE_NAME : `${MACHINE_NAME}-${index + 1}`;
    if (machine.name !== name) await cli(["machine", "rename", machine.id, name]);
  }
  // Only the demo project's threads.
  for (const thread of await cliJson(["thread", "list", "--project", projectId])) {
    if (thread.projectId !== projectId) throw new Error(`bb listed thread ${thread.id} of another project for the demo project`);
    await cli(["thread", "archive", thread.id]);
  }
  const set = (key, value) => cli(["plugin", "config", PLUGIN_ID, "set", key, value]);
  // Only the three demo keys: no local discovery (the kept HOME holds the
  // live check's files) and none of the live check's extra targets.
  await set("autoDiscoverLocalOmniRoute", "false");
  await set("extraTargetsJson", "[]");
  await set("sourceLabel", "AI Gateway");
  await set("omnirouteBaseUrl", gateway.baseUrl);
  await set("omnirouteCodexKey", gateway.keys.codex);
  await set("omnirouteClaudeKey", gateway.keys.claude);
  await set("omnirouteAntigravityKey", gateway.keys.antigravity);
  log("prepared: machine renamed, threads archived, the plugin reads the demo gateway");

  // 3. Chrome: isolated, and its only way out is the guard proxy.
  const { guardedContext, launchGuardedBrowser } = await import("./repo-images/browser.mjs");
  const guard = proxy;
  browser = await launchGuardedBrowser({ executablePath: values.chrome, env: isolated(home), proxy: guard });
  const newPage = async (scale = SCALE) => {
    const { context, blocked: aborted } = await guardedContext(browser, guard, { viewport: VIEWPORT, deviceScaleFactor: scale });
    context.on("close", () => aborted.forEach((origin) => blocked.add(origin)));
    return { context, page: await context.newPage() };
  };

  /** Goes through the first-run guide without importing anything, if bb shows it. */
  const finishGuide = async () => {
    const { context, page } = await newPage();
    try {
      await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
      const step = page.locator('nav button[aria-current="step"]');
      const sidebar = page.locator('[data-sidebar="sidebar"]');
      await step.or(sidebar).first().waitFor({ state: "visible", timeout: 30_000 });
      for (let i = 0; i < 12 && (await step.count()) > 0; i += 1) {
        await page.waitForTimeout(1500);
        const clicked = await page.evaluate(() => {
          const next = /^(Continue|Next|Skip|Done|Finish|Start using bb|Get started|Later|Not now)/u;
          const button = [...document.querySelectorAll("button")]
            .filter((item) => item.getClientRects().length > 0 && next.test(item.innerText.trim()))
            .at(-1);
          if (button === undefined || button.disabled) return null;
          button.click();
          return button.innerText.trim();
        });
        if (clicked !== null) log(`first-run guide: ${clicked}`);
      }
      await sidebar.first().waitFor({ state: "visible", timeout: 30_000 });
    } finally {
      await context.close();
    }
  };

  /**
   * The home screen with the Provider usage card open, freshly reloaded,
   * on `tab` ("All accounts" or a provider), once `expect` is shown.
   */
  const openCard = async (page, tab, expect) => {
    await page.goto(`${base}/`, { waitUntil: "domcontentloaded" });
    await page.locator('[data-sidebar="sidebar"]').first().waitFor({ state: "visible", timeout: 30_000 });
    const card = page.locator('section[aria-label="Provider usage"]');
    const toggle = page.getByRole("button", { name: "Provider usage", exact: true });
    await toggle.waitFor({ timeout: 30_000 });
    if (!(await card.isVisible())) await toggle.click();
    await card.waitFor({ state: "visible", timeout: 30_000 });
    await page.getByRole("button", { name: "Reload provider usage" }).click({ timeout: 30_000 });
    await page.getByRole("tab", { name: tab, exact: true }).click({ timeout: 30_000 });
    for (const text of expect) await card.getByText(text, { exact: false }).first().waitFor({ timeout: 30_000 });
    return card;
  };
  /** Opens the row of a usage window (its reset time and spend). */
  const expandRow = async (card, label, detail) => {
    await card.locator("button", { hasText: label }).first().click();
    await card.getByText(detail, { exact: false }).first().waitFor({ timeout: 10_000 });
  };

  await finishGuide();
  mkdirSync(values.shots, { recursive: true });
  mkdirSync(values.docs, { recursive: true });

  const READY = {
    "All accounts": ["Codex (OmniRoute)", "Pro · 7d $18.40", "Max 5x · 7d $12.80"],
    Codex: ["Pro · 7d $18.40", "Key 7d"],
    "Claude Code": ["Max 5x · 7d $12.80", "Share 5h", "Share 7d", "Key 7d"],
    Antigravity: ["Ultra · 7d $6.75", "7d · Claude/GPT"],
  };

  {
    const { context, page } = await newPage();
    await openCard(page, "All accounts", READY["All accounts"]);
    await shoot(page, join(values.shots, "provider-usage.png"), "provider-usage.png");
    await context.close();
  }
  {
    const { context, page } = await newPage();
    const card = await openCard(page, "Claude Code", READY["Claude Code"]);
    await expandRow(card, "Key 7d", "$12.80 / $40");
    await shoot(page, join(values.shots, "quota-shares.png"), "quota-shares.png");
    await context.close();
  }
  // The card of each provider tab at 2x, for the hero and the social preview.
  const cards = [];
  for (const tab of TABS) {
    const { context, page } = await newPage(2);
    const card = await openCard(page, tab, READY[tab]);
    if (tab === "Claude Code") await expandRow(card, "Key 7d", "$12.80 / $40");
    await page.waitForTimeout(500);
    const box = await card.boundingBox();
    if (box === null) throw new Error(`the ${tab} card has no box`);
    const clip = { x: Math.floor(box.x), y: Math.floor(box.y), width: Math.ceil(box.width), height: Math.ceil(box.height) };
    cards.push({ png: await shoot(page, null, `${tab} card`, { clip }), width: clip.width, height: clip.height });
    await context.close();
  }
  await compose(cards);

  // Failed readings: a revoked Codex key and an Antigravity outage. The
  // plugin refreshes at most every 5 s, so wait that out first.
  gateway.failSome();
  await sleep(6000);
  {
    const { context, page } = await newPage();
    await openCard(page, "All accounts", ["Sign in to this account", "HTTP 503", "Max 5x · 7d $12.80"]);
    await shoot(page, join(values.shots, "failed-readings.png"), "failed-readings.png");
    await context.close();
  }

  // The settings page shows a neutral URL; the keys stay the demo keys, shown masked.
  await set("omnirouteBaseUrl", SHOWN_BASE_URL);
  {
    const { context, page } = await newPage();
    await page.goto(`${base}/settings/plugins/${PLUGIN_ID}`, { waitUntil: "domcontentloaded" });
    await page.locator(`input[value="${SHOWN_BASE_URL}"]`).waitFor({ timeout: 30_000 });
    await shoot(page, join(values.shots, "plugin-settings.png"), "plugin-settings.png");
    await context.close();
  }

  if (proxy.refused.length > 0) throw new Error(`the bb answered with redirects (refused): ${proxy.refused.join("; ")}`);
  if (gateway.errors.length > 0) throw new Error(`the demo gateway failed: ${gateway.errors[0]}`);
  for (const entry of proxy.blocked) blocked.add(entry.replace(/^\S+ /u, ""));
  if (blocked.size > 0) log(`Chrome was kept from reaching ${blocked.size} other destination(s): ${[...blocked].join(", ")}`);
  log(`the demo gateway answered ${gateway.requests.length} request(s)`);
}

/** lucide `chart-column` (ISC license), the plugin's branding icon. */
const ICON =
  '<svg viewBox="0 0 24 24" fill="none" stroke="#f4f6fa" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
  '<path d="M3 3v16a2 2 0 0 0 2 2h16"/><path d="M18 17V9"/><path d="M13 17V5"/><path d="M8 17v-3"/></svg>';

/** Renders our own offline page (only data: URLs) to a PNG. */
async function render(html, viewport, scale) {
  const context = await browser.newContext({ viewport, deviceScaleFactor: scale, offline: true, serviceWorkers: "block" });
  try {
    await context.route("**/*", (route) => (route.request().url().startsWith("data:") ? route.continue() : route.abort("blockedbyclient")));
    const page = await context.newPage();
    await page.setContent(html, { waitUntil: "load" });
    return await page.screenshot({ fullPage: true });
  } finally {
    await context.close();
  }
}

const img = (card, width) =>
  `<img src="data:image/png;base64,${card.png.toString("base64")}" style="width:${width}px;height:${Math.round((card.height * width) / card.width)}px">`;

/**
 * docs/hero.png (the three cards side by side, at 2x) and
 * docs/social-preview.png (1280x640: icon, name, the same cards; GitHub
 * takes up to 1 MB), both from the frames that passed the text preflight.
 */
async function compose(cards) {
  const font = 'font-family: Inter, "Segoe UI", system-ui, sans-serif;';
  const cardWidth = Math.max(...cards.map((card) => card.width));
  const hero = await render(
    `<!doctype html><html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  body { ${font} background: linear-gradient(135deg, #eef1f6 0%, #e2e7f0 100%); }
  main { display: flex; gap: 32px; justify-content: center; align-items: flex-start; padding: 36px 40px; }
  img { display: block; border-radius: 10px; box-shadow: 0 10px 30px rgba(29, 36, 51, 0.18); }
</style></head><body><main>${cards.map((card) => img(card, cardWidth)).join("")}</main></body></html>`,
    { width: cardWidth * 3 + 64 + 80, height: 200 },
    2,
  );
  const heroPath = join(values.docs, "hero.png");
  writeFileSync(heroPath, hero);
  log(`${shown(heroPath)} (${(hero.length / 1024).toFixed(0)} KB)`);

  const width = Math.floor((1280 - 2 * 64 - 2 * 32) / 3);
  const social = await render(
    `<!doctype html><html><head><meta charset="utf-8"><style>
  * { box-sizing: border-box; margin: 0; }
  body {
    width: 1280px; height: 640px; overflow: hidden; ${font}
    background: linear-gradient(135deg, #1d2433 0%, #2c3a52 100%); color: #f4f6fa;
    display: flex; flex-direction: column; justify-content: center; gap: 36px;
  }
  header { padding: 0 64px; display: flex; align-items: center; gap: 28px; }
  header svg { width: 84px; height: 84px; flex: none; }
  h1 { font-size: 56px; font-weight: 700; letter-spacing: -0.5px; line-height: 1; }
  header p { margin-top: 14px; font-size: 24px; color: #b8c2d6; }
  main { display: flex; gap: 32px; padding: 0 64px; align-items: flex-start; }
  img { display: block; border-radius: 10px; box-shadow: 0 12px 40px rgba(0, 0, 0, 0.45); }
</style></head><body>
  <header>${ICON}<div><h1>AI Gateway Usage</h1><p>Subscription windows, quota shares and key spend in bb's Provider usage card</p></div></header>
  <main>${cards.map((card) => img(card, width)).join("")}</main>
</body></html>`,
    { width: 1280, height: 640 },
    1,
  );
  if (social.length >= 1024 * 1024) throw new Error("the social preview is 1 MB or more; GitHub rejects it");
  const socialPath = join(values.docs, "social-preview.png");
  writeFileSync(socialPath, social);
  log(`${shown(socialPath)} (${(social.length / 1024).toFixed(0)} KB)`);
}

let failed = false;
try {
  await main();
} catch (error) {
  failed = true;
  console.error(`[repo-images] ${error instanceof Error ? error.message : String(error)}`);
} finally {
  await cleanup();
}
process.exit(signalled ?? (failed ? 1 : 0));
