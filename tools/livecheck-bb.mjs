#!/usr/bin/env node
/**
 * Live check on a throwaway bb: installs the plugin from this checkout into a
 * fresh bb on its own ports, data directory, and fake HOME, configures it
 * through bb's CLI, and reads every resource through bb's own
 * `provider-usage.v1` RPC. It never touches the bb you work in (port 38886)
 * and never reads the real ~/.config/bb or ~/.codex of this machine.
 *
 * Usage:
 *   node tools/livecheck-bb.mjs [options]
 *
 *   --port <n>           server port of the throwaway bb (default 39906; the
 *                        host daemon gets the next one)
 *   --bb-version <v>     bb-app version to run (default: the bb version of the
 *                        newest CHANGELOG.md entry)
 *   --bb-app <dir>       use this unpacked bb-app package instead of npm
 *   --keep               leave the throwaway bb running and keep its data
 *
 * Real gateway mode (local only, never in CI):
 *   --gateway <url>      OmniRoute origin to check against instead of the test
 *                        gateway
 *   --keys-file <path>   0600 dotenv file with dedicated test keys:
 *                        OMNIROUTE_API_KEY (Codex), OMNIROUTE_CLAUDE_KEY
 *                        (Claude Code), GEMINI_API_KEY (Antigravity); any subset
 *   --record <dir>       save sanitized copies of the gateway's responses here
 *
 * Test gateway mode checks Codex, Claude Code, and Antigravity readings from
 * secret settings, failure scenarios from 0600 key files, and that no test key
 * reaches RPC output, plugin settings output, or logs. Real gateway mode puts
 * the keys into the fake HOME's local discovery files (so they never appear on
 * a command line), reads every resource, prints what bb receives, and checks
 * for key leaks.
 *
 * Exit code 0: everything was checked and passed. 1: something failed or could
 * not be checked. bb and the test gateway need a real network stack (loopback
 * listeners), so run it outside a command sandbox if it cannot bind.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { promisify } from "node:util";
import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { setTimeout as sleep } from "node:timers/promises";

import {
  assertNoKeys,
  FAILURE_TARGETS,
  KEYS,
  ROUTES,
  verifyAntigravity,
  verifyClaude,
  verifyCodex,
  verifyFailure,
} from "./livecheck-scenarios.mjs";
import { startMockOmniRoute } from "./mock-omniroute.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ID = "ai-gateway-usage";
/** The bb you work in. Nothing here may talk to it. */
const LIVE_PORT = 38886;

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "39906" },
    "bb-version": { type: "string" },
    "bb-app": { type: "string" },
    keep: { type: "boolean", default: false },
    gateway: { type: "string" },
    "keys-file": { type: "string" },
    record: { type: "string" },
  },
});

const port = Number(values.port);
if (!Number.isInteger(port) || port < 1024 || port > 65534) {
  throw new Error(`invalid --port: ${values.port}`);
}
if ([port, port + 1].includes(LIVE_PORT)) {
  throw new Error(`port ${LIVE_PORT} is the bb you work in; use another --port`);
}
const realMode = values.gateway !== undefined;
if (realMode !== (values["keys-file"] !== undefined)) {
  throw new Error("--gateway and --keys-file go together");
}
if (values.record && !realMode) {
  throw new Error("--record needs --gateway and --keys-file");
}

const log = (...args) => console.log("[livecheck:bb]", ...args);

// Run the throwaway bb with the usual umask, so directories it creates in the
// fake HOME (such as ~/.codex) are not group-writable: local discovery rightly
// refuses to read through those.
process.umask(0o022);

function defaultBbVersion() {
  const changelog = readFileSync(join(ROOT, "CHANGELOG.md"), "utf8");
  const match = /^## \S+ \(bb (\d+\.\d+\.\d+)\)/mu.exec(changelog);
  if (!match) throw new Error("CHANGELOG.md names no bb version; pass --bb-version");
  return match[1];
}
const bbVersion = values["bb-version"] ?? defaultBbVersion();

function findBbApp(version) {
  if (values["bb-app"]) return resolve(values["bb-app"]);
  try {
    const global = join(execFileSync("npm", ["root", "-g"], { encoding: "utf8" }).trim(), "bb-app");
    if (JSON.parse(readFileSync(join(global, "package.json"), "utf8")).version === version) {
      return global;
    }
  } catch {}
  const cache = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "bb-plugin-ai-gateway-usage");
  const dir = join(cache, `bb-app-${version}`);
  const pkg = join(dir, "node_modules", "bb-app");
  if (!existsSync(join(pkg, "package.json"))) {
    log(`installing bb-app@${version} into ${dir}`);
    mkdirSync(dir, { recursive: true });
    execFileSync(
      "npm",
      ["install", "--prefix", dir, `bb-app@${version}`, "--no-audit", "--no-fund", "--loglevel=error"],
      { stdio: "inherit" },
    );
  }
  return pkg;
}

/** Parse a 0600 dotenv keys file without echoing its values. */
function readKeysFile(file) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.isSymbolicLink() || (stat.mode & 0o7777 & ~0o600) !== 0) {
    throw new Error(`${file} must be a regular file with mode 0600 or 0400`);
  }
  const keys = {};
  for (const line of readFileSync(file, "utf8").split(/\r?\n/u)) {
    const match = /^\s*(?:export\s+)?([A-Z_][A-Z0-9_]*)\s*=\s*(.*?)\s*$/u.exec(line);
    if (!match || line.trimStart().startsWith("#")) continue;
    keys[match[1]] = match[2].replace(/^(["'])(.*)\1$/u, "$2");
  }
  const known = {
    codex: keys.OMNIROUTE_API_KEY,
    claude: keys.OMNIROUTE_CLAUDE_KEY,
    antigravity: keys.GEMINI_API_KEY,
  };
  if (!Object.values(known).some(Boolean)) {
    throw new Error(`${file} has none of OMNIROUTE_API_KEY, OMNIROUTE_CLAUDE_KEY, GEMINI_API_KEY`);
  }
  return known;
}

// ---------------------------------------------------------------------------
// The throwaway bb
// ---------------------------------------------------------------------------

const base = `http://127.0.0.1:${port}`;
let bb = null;
let work = null;

function testEnv() {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!key.startsWith("BB_")) env[key] = value;
  }
  env.BB_SERVER_URL = base;
  if (bb) {
    env.HOME = bb.home;
    env.XDG_CONFIG_HOME = join(bb.home, ".config");
    env.BB_DATA_DIR = bb.dataDir;
    env.BB_HOST_DAEMON_PORT = String(port + 1);
  }
  return env;
}

const execFileAsync = promisify(execFile);

/**
 * Run the test bb's CLI. Asynchronous on purpose: the test gateway lives in
 * this process and must keep answering while bb's plugin calls it.
 */
async function bbCli(args) {
  const { stdout } = await execFileAsync(process.execPath, [join(bb.app, "dist", "bb.js"), ...args], {
    encoding: "utf8",
    env: testEnv(),
    maxBuffer: 16 * 1024 * 1024,
  });
  return stdout;
}
const bbJson = async (args) => JSON.parse(await bbCli([...args, "--json"]));

async function answers(url) {
  try {
    await fetch(url, { signal: AbortSignal.timeout(2000) });
    return true;
  } catch {
    return false;
  }
}

async function startBb() {
  if ((await answers(`${base}/`)) || (await answers(`http://127.0.0.1:${port + 1}/`))) {
    throw new Error(`port ${port} or ${port + 1} is in use (a bb left over from an earlier run?); stop it or pass another --port`);
  }
  const app = findBbApp(bbVersion);
  work = mkdtempSync(join(tmpdir(), "bb-aigw-livecheck-"));
  const home = join(work, "home");
  const dataDir = join(work, "data");
  // Local discovery refuses group/world-writable ancestors: keep the fake HOME private.
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(join(home, ".config", "bb"), { recursive: true, mode: 0o700 });
  mkdirSync(dataDir, { mode: 0o700 });
  const logPath = join(work, "bb.log");
  bb = { app, home, dataDir, logPath, pid: null, exited: null };
  const logFile = openSync(logPath, "a");
  const child = spawn(
    process.execPath,
    [
      join(app, "dist", "bb-app.js"),
      "--data-dir", dataDir,
      "--server-port", String(port),
      "--host-daemon-port", String(port + 1),
      "--no-in-app-updates",
      "--bundled",
    ],
    { stdio: ["ignore", logFile, logFile], detached: true, env: testEnv() },
  );
  bb.pid = child.pid;
  child.on("exit", (code) => {
    bb.exited = code ?? "signal";
  });
  child.unref();
  log(`bb ${bbVersion} starting on ${base} (data in ${dataDir})`);
  for (let second = 0; second < 120; second += 1) {
    if (bb.exited !== null) {
      const tail = readFileSync(logPath, "utf8").split("\n").slice(-15).join("\n");
      throw new Error(`bb exited during start (${bb.exited}):\n${tail}`);
    }
    if (await answers(`${base}/`)) return;
    await sleep(1000);
  }
  throw new Error(`bb did not answer on ${base} within 120s`);
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let stopped = false;
async function stopBb() {
  if (!bb || stopped) return;
  stopped = true;
  try {
    execFileSync(process.execPath, [join(bb.app, "dist", "bb-app.js"), "stop", "--data-dir", bb.dataDir], {
      stdio: "ignore",
      timeout: 60_000,
      env: testEnv(),
    });
  } catch {}
  for (const signal of ["SIGTERM", "SIGKILL"]) {
    if (!alive(bb.pid)) break;
    try {
      process.kill(-bb.pid, signal);
    } catch {}
    for (let i = 0; i < 20 && alive(bb.pid); i += 1) await sleep(500);
  }
  if (alive(bb.pid)) {
    log(`bb (pid ${bb.pid}) did not stop; its data stays in ${work}`);
  } else {
    rmSync(work, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// Plugin steps
// ---------------------------------------------------------------------------

async function pluginEntry() {
  const listed = await bbJson(["plugin", "list"]);
  const plugins = listed.plugins ?? listed;
  return plugins.find((plugin) => (plugin.id ?? plugin.pluginId) === PLUGIN_ID);
}

async function waitForRunning() {
  let entry;
  for (let attempt = 0; attempt < 30; attempt += 1) {
    entry = await pluginEntry();
    if (entry?.status === "running") return entry;
    await sleep(1000);
  }
  throw new Error(`plugin did not reach "running" (status: ${entry?.status ?? "missing"})`);
}

function writePrivate(file, content) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  writeFileSync(file, content, { mode: 0o600 });
}

async function rpc(method, input) {
  const inputPath = join(work, "rpc-input.json");
  writeFileSync(inputPath, JSON.stringify(input));
  return await bbJson(["plugin", "rpc", "call", PLUGIN_ID, method, "--input-file", inputPath]);
}

const outputs = [];
async function readAll() {
  const listed = await rpc("provider-usage.v1.listResources", {});
  outputs.push(JSON.stringify(listed));
  const results = new Map();
  for (const resource of listed.resources) {
    const result = await rpc("provider-usage.v1.getResource", { resourceId: resource.id, refresh: true });
    outputs.push(JSON.stringify(result));
    results.set(resource.id, { resource, result });
  }
  return { listed, results };
}

async function leakSources() {
  return [
    ...outputs,
    await bbCli(["plugin", "config", PLUGIN_ID, "--json"]),
    await bbCli(["plugin", "logs", PLUGIN_ID]),
    readFileSync(bb.logPath, "utf8"),
  ].join("\n");
}

function describe(result) {
  const usage = result.usage;
  if (usage.status !== "ok") {
    return `${usage.status}${usage.message ? `: ${usage.message}` : ""}`;
  }
  const windows = usage.windows.map((w) => `${w.label} ${w.usedPercent}%`).join(", ");
  return `ok${usage.planLabel ? ` [${usage.planLabel}]` : ""}: ${windows || "no windows"}`;
}

function summary(lines) {
  for (const line of lines) log(line);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      ["### Live check on a throwaway bb", "", ...lines.map((line) => `- ${line}`), ""].join("\n"),
    );
  }
}

async function checkTestGateway() {
  const gateway = await startMockOmniRoute({ routes: ROUTES });
  try {
    const keyDir = join(bb.home, ".config", "bb", "livecheck");
    const extraTargets = FAILURE_TARGETS.map((target) => {
      const keyFile = join(keyDir, `${target.id}.key`);
      writePrivate(keyFile, `${target.key}\n`);
      return {
        id: target.id,
        adapter: "omniroute",
        providerId: "codex",
        label: `Live check: ${target.id}`,
        baseUrl: gateway.baseUrl,
        keyFile,
      };
    });

    const set = (key, value) => bbCli(["plugin", "config", PLUGIN_ID, "set", key, value]);
    await set("omnirouteBaseUrl", `${gateway.baseUrl}/v1`);
    await set("omnirouteCodexKey", KEYS.codex);
    await set("omnirouteClaudeKey", KEYS.claude);
    await set("omnirouteAntigravityKey", KEYS.antigravity);
    await set("extraTargetsJson", JSON.stringify(extraTargets));
    await waitForRunning();

    const sources = await bbJson(["plugin", "rpc", "list", "--method", "provider-usage.v1.listResources"]);
    assert.ok(JSON.stringify(sources).includes(PLUGIN_ID), "bb does not list the plugin as a provider-usage source");

    const before = gateway.requests.length;
    const listed = await rpc("provider-usage.v1.listResources", {});
    assert.equal(gateway.requests.length, before, "listResources must not contact the gateway");
    assert.equal(listed.label, "AI Gateway");
    const ids = listed.resources.map((resource) => resource.id.split("~")[0]);
    assert.deepEqual(ids, [
      "omniroute:codex",
      "omniroute:claude-code",
      "omniroute:acp-antigravity",
      ...FAILURE_TARGETS.map((target) => target.id),
    ]);

    const { results } = await readAll();
    const byLogicalId = new Map(
      [...results.values()].map(({ resource, result }) => [resource.id.split("~")[0], result]),
    );
    const lines = [];
    const check = (id, verify) => {
      const result = byLogicalId.get(id);
      try {
        verify(result);
      } catch (error) {
        throw new Error(`${id} (${describe(result)}): ${error instanceof Error ? error.message : error}`);
      }
      lines.push(`${id}: ${describe(result)}`);
    };
    check("omniroute:codex", verifyCodex);
    check("omniroute:claude-code", verifyClaude);
    check("omniroute:acp-antigravity", verifyAntigravity);
    for (const target of FAILURE_TARGETS) {
      check(target.id, (result) => verifyFailure(result, target.status, target.id));
    }

    assertNoKeys(await leakSources());
    lines.push(`no test key in RPC output, plugin settings, plugin logs, or the bb log (${gateway.requests.length} gateway requests)`);
    summary(lines);
  } finally {
    await gateway.close();
  }
}

async function checkRealGateway() {
  const keys = readKeysFile(values["keys-file"]);
  const secrets = Object.values(keys).filter(Boolean);
  const recordDir = values.record ? resolve(values.record) : undefined;
  // The plugin talks to a local proxy that forwards to the real gateway, so
  // responses can be recorded without the plugin knowing.
  const proxy = await startMockOmniRoute({ upstream: values.gateway, recordDir, secrets });
  try {
    // Keys go into the fake HOME's discovery files, never onto a command line.
    const env = [`OMNIROUTE_BASE_URL=${proxy.baseUrl}`];
    if (keys.codex) env.push(`OMNIROUTE_API_KEY=${keys.codex}`);
    if (keys.antigravity) env.push(`GEMINI_API_KEY=${keys.antigravity}`);
    writePrivate(join(bb.home, ".config", "bb", "omniroute-runtime.env"), env.join("\n") + "\n");
    if (keys.claude) {
      writePrivate(join(bb.home, ".config", "bb", "omniroute-claude.key"), `${keys.claude}\n`);
    }
    await bbCli(["plugin", "reload", PLUGIN_ID]);
    await waitForRunning();

    const { listed, results } = await readAll();
    const expected = ["codex", "claude", "antigravity"].filter((name) => keys[name]).length;
    assert.equal(listed.resources.length, expected, "every key in --keys-file must become a resource");
    const lines = [...results.values()].map(
      ({ resource, result }) => `${resource.providerId}: ${describe(result)}`,
    );
    assertNoKeys(await leakSources(), secrets);
    lines.push(`no key in RPC output, plugin settings, plugin logs, or the bb log (${proxy.requests.length} gateway requests)`);
    if (recordDir) {
      const refused = proxy.recorded.filter((entry) => entry.startsWith("refused"));
      lines.push(`recorded ${proxy.recorded.length - refused.length} sanitized response(s) into ${recordDir}`);
      if (refused.length > 0) throw new Error(`recorder ${refused[0]}`);
    }
    summary(lines);
  } finally {
    await proxy.close();
  }
}

// ---------------------------------------------------------------------------

for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    stopBb().finally(() => process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGTERM" ? 15 : 1)));
  });
}

let failed = false;
try {
  for (const file of ["server.js", "server.meta.json"]) {
    if (!existsSync(join(ROOT, "dist", file))) throw new Error(`dist/${file} is missing; run npm run build first`);
  }
  await startBb();
  await bbCli(["plugin", "install", ROOT, "--yes"]);
  assert.ok(await pluginEntry(), "the plugin is not installed in the test bb");
  log("plugin installed from", ROOT);
  if (realMode) await checkRealGateway();
  else await checkTestGateway();
  log("OK");
} catch (error) {
  failed = true;
  console.error("[livecheck:bb] FAILED:", error instanceof Error ? error.message : error);
  if (bb && existsSync(bb.logPath)) {
    console.error(readFileSync(bb.logPath, "utf8").split("\n").slice(-10).join("\n"));
  }
} finally {
  if (values.keep && bb) {
    log(`bb is still running on ${base}; stop it with: node ${join(bb.app, "dist", "bb-app.js")} stop --data-dir ${bb.dataDir}`);
  } else {
    await stopBb();
  }
}
process.exit(failed ? 1 : 0);
