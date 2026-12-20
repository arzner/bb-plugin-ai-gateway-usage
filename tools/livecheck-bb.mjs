#!/usr/bin/env node
/**
 * Live check on a throwaway bb: installs the plugin from this checkout into a
 * fresh bb on its own ports, data directory, and fake HOME, configures it
 * through bb's CLI, and reads every resource through bb's own
 * `provider-usage.v1` RPC. It never touches the bb you work in (ports
 * 38886/38887) and never reads this machine's real ~/.config/bb, ~/.codex,
 * ~/.claude, or provider environment variables.
 *
 * Usage:
 *   node tools/livecheck-bb.mjs [options]
 *
 *   --port <n>           server port of the throwaway bb (default 39906; the
 *                        host daemon gets the next one)
 *   --bb-version <v>     bb-app version to run (default: the bb version of the
 *                        newest CHANGELOG.md entry)
 *   --bb-app <dir>       use this unpacked bb-app package instead of npm
 *   --out <dir>          also write a Markdown report (report.md) of the run
 *                        to <dir>, passed or failed, keys redacted (CI posts
 *                        it as a pull request comment)
 *   --keep               leave the throwaway bb running and keep its data
 *                        (test gateway mode only) for npm run repo-images:
 *                        adds a demo project named after a random nonce and,
 *                        once everything passed and bb still serves, writes
 *                        livecheck-report/kept-bb.json (0600); otherwise bb
 *                        is stopped and its directory removed
 *
 * Real gateway mode (local only, never in CI):
 *   --gateway <url>      OmniRoute origin to check against instead of the test
 *                        gateway
 *   --keys-file <path>   0600 dotenv file with dedicated test keys:
 *                        OMNIROUTE_API_KEY (Codex), OMNIROUTE_CLAUDE_KEY
 *                        (Claude Code), GEMINI_API_KEY (Antigravity); any subset
 *   --record <dir>       also write sanitized copies of the gateway's
 *                        responses to <dir> (new or empty; files 0600), as a
 *                        starting point for fixtures, and check that the
 *                        built plugin shows the same windows from them
 *
 * Test gateway mode checks Codex and Antigravity readings from secret
 * settings, Claude Code from the fake HOME's standard discovery files, error
 * and validation scenarios from 0600 key files, and that no key reaches RPC
 * output, plugin settings, plugin logs, or any bb log. Real gateway mode puts
 * the keys into the fake HOME's discovery files (never onto a command line),
 * requires a successful reading for every key, and checks for leaks.
 *
 * Exit code 0: everything was checked and passed. 1: something failed or could
 * not be checked. bb and the test gateway need real loopback listeners, so run
 * it outside a command sandbox if it cannot bind.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import net from "node:net";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { randomBytes } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { parseArgs, promisify } from "node:util";

import {
  assertNoKeys,
  KEY_FILE_TARGETS,
  KEYS,
  redactKeys,
  ROUTES,
  verifyAntigravity,
  verifyClaude,
  verifyCodex,
  verifyKeyFileTarget,
} from "./livecheck-scenarios.mjs";
import { keepOrStop, KEPT_MARKER, keptNonce, keptProjectName } from "./kept-bb.mjs";
import { allowListed, bbServesApp, guardNetworkEnv, npmConfigFiles, npmEnv, passThroughEnv } from "./livecheck-env.mjs";
import { startMockOmniRoute } from "./mock-omniroute.mjs";
import { replayDifferences, replayRecordings } from "./replay-recording.mjs";

// --out, read from the raw arguments before anything else can fail (the
// network guard, option parsing): a failed report is written first and only
// the final one replaces it, so a run that stops early never leaves an
// earlier report. Given more than once, it is refused after parsing.
const rawArgs = process.argv.slice(2);
// Options end at `--`, as for parseArgs.
const outArgs = (rawArgs.includes("--") ? rawArgs.slice(0, rawArgs.indexOf("--")) : rawArgs)
  .flatMap((arg, i, all) => (arg === "--out" ? [all[i + 1]] : arg.startsWith("--out=") ? [arg.slice(6)] : []));
const earlyOut = outArgs.length === 1 && outArgs[0] && !outArgs[0].startsWith("--") ? outArgs[0] : undefined;
if (earlyOut) writeReportFile(earlyOut, "## Live check on a throwaway bb\n\n**Failed**: the run did not finish; see the CI log.\n");

/**
 * --out: report.md written atomically and owner-only. Every component of the
 * directory's path that exists must be a real directory, not a symlink;
 * missing ones are created (0700) one by one. The report is a new file (`wx`,
 * 0600, never through an existing file or symlink), then renamed over
 * report.md, which replaces a symlink there instead of following it.
 */
function writeReportFile(out, text) {
  const dir = resolve(out);
  let current = sep;
  for (const part of dir.split(sep).filter(Boolean)) {
    current = join(current, part);
    let stat;
    try {
      stat = lstatSync(current);
    } catch {
      mkdirSync(current, { mode: 0o700 });
      stat = lstatSync(current);
    }
    if (!stat.isDirectory()) throw new Error("--out: every component of the path must be a real directory");
  }
  const temporary = join(dir, `.report.md.${randomBytes(6).toString("hex")}.tmp`);
  writeFileSync(temporary, text, { mode: 0o600, flag: "wx" });
  try {
    renameSync(temporary, join(dir, "report.md"));
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

// Before any network call: NODE_USE_ENV_PROXY and --use-env-proxy (they take
// effect when Node starts and would route global fetch() through HTTP_PROXY) and
// remote-browser variables are refused; HTTP(S)_PROXY, ALL_PROXY and
// NO_PROXY (any case) are removed, so neither this process nor the bb, CLI,
// npm, or git it starts uses a proxy.
const network = guardNetworkEnv();
if (network.refused !== null) {
  console.error(`[livecheck:bb] ${network.refused}`);
  process.exit(1);
}
if (network.removed.length > 0) {
  console.log(`[livecheck:bb] ignoring ${network.removed.join(", ")}: the live check talks to loopback servers directly`);
}

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ID = "ai-gateway-usage";
/** Server and host daemon ports of the bb you work in. Nothing here may touch them. */
const LIVE_PORTS = new Set([38886, 38887]);

const { values } = parseArgs({
  options: {
    port: { type: "string", default: "39906" },
    "bb-version": { type: "string" },
    "bb-app": { type: "string" },
    keep: { type: "boolean", default: false },
    gateway: { type: "string" },
    "keys-file": { type: "string" },
    record: { type: "string" },
    out: { type: "string" },
  },
});

/**
 * --out: the final report: passed or failed and the summary lines, keys
 * redacted. A failure is never described by its message (it may name local
 * paths); the CI log has the details.
 */
function writeReport(failedRun) {
  const text = [
    "## Live check on a throwaway bb",
    "",
    failedRun ? "**Failed**: see the CI log for the reason." : "**Passed**",
    "",
    ...reportLines.map((line) => `- ${line}`),
    "",
  ].join("\n");
  writeReportFile(earlyOut, redactKeys(text, keysInUse));
}

if (values.out !== undefined && values.out !== earlyOut) throw new Error("--out must be given once, with a directory");

const port = Number(values.port);
if (!Number.isInteger(port) || port < 1024 || port > 65534) {
  throw new Error(`invalid --port: ${values.port}`);
}
if (LIVE_PORTS.has(port) || LIVE_PORTS.has(port + 1)) {
  throw new Error("ports 38886/38887 belong to the bb you work in; use another --port");
}
const realMode = values.gateway !== undefined;
if (realMode !== (values["keys-file"] !== undefined)) {
  throw new Error("--gateway and --keys-file go together");
}
if (values.keep && realMode) {
  // The proxy the plugin talks to ends with this process; a kept bb
  // would later send the keys to whatever process takes over that port.
  throw new Error("--keep cannot be combined with --gateway");
}
if (values.record !== undefined && !realMode) {
  throw new Error("--record needs --gateway and --keys-file");
}
const recordDir = values.record === undefined ? undefined : checkRecordDir(values.record);

/** --record: a new directory, or an empty one, never inside the run's temporary files. */
function checkRecordDir(dir) {
  const full = resolve(dir);
  if (existsSync(full)) {
    const stat = lstatSync(full);
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw new Error("--record must name a directory");
    if (readdirSync(full).length > 0) throw new Error("--record must name a new or empty directory");
  }
  return full;
}

/** Every key this run may handle; redacted from everything the script prints. */
let keysInUse = Object.values(KEYS);
const log = (...args) =>
  console.log("[livecheck:bb]", ...args.map((arg) => redactKeys(String(arg), keysInUse)));
const gatewayUrl = realMode ? checkGatewayUrl(values.gateway) : undefined;

function isLoopback(hostname) {
  const host = hostname.replace(/^\[|\]$/gu, "").toLowerCase();
  return host === "localhost" || host === "::1" || host === "0.0.0.0" || /^127\./u.test(host);
}

/** Validate --gateway: http(s), no credentials, never a port of either bb on this machine. */
function checkGatewayUrl(raw) {
  const url = new URL(raw);
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    throw new Error("--gateway must be an http:// or https:// URL");
  }
  if (url.username || url.password) throw new Error("--gateway must not contain credentials");
  const gatewayPort = Number(url.port || (url.protocol === "https:" ? 443 : 80));
  // Reserved port numbers are refused whatever the host name says: names like
  // "localhost." or a DNS alias can still resolve to this machine.
  if (LIVE_PORTS.has(gatewayPort) || [port, port + 1].includes(gatewayPort)) {
    throw new Error(`--gateway must not use port ${gatewayPort} (a bb on this machine)`);
  }
  if (isLoopback(url.hostname)) {
    log("note: --gateway points at this machine");
  }
  return url.origin;
}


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

/**
 * The unpacked bb-app of `version`: --bb-app, the global install when it
 * matches, or a private cache. npm runs with npmEnv() (allow-listed
 * variables, no npm_config_* or proxy of this machine, its own HOME and npm
 * cache) in the cache directory, so no real or project .npmrc applies.
 */
function findBbApp(version) {
  if (values["bb-app"]) return resolve(values["bb-app"]);
  const cache = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "bb-plugin-ai-gateway-usage");
  const env = npmEnv(process.env, cache);
  mkdirSync(env.HOME, { recursive: true, mode: 0o700 });
  // npm's user and global config: empty files of this run, rewritten each time.
  for (const file of Object.values(npmConfigFiles(cache))) writeFileSync(file, "", { mode: 0o600 });
  try {
    const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8", env, cwd: cache });
    const global = join(root.trim(), "bb-app");
    if (JSON.parse(readFileSync(join(global, "package.json"), "utf8")).version === version) {
      return global;
    }
  } catch {}
  const dir = join(cache, `bb-app-${version}`);
  const pkg = join(dir, "node_modules", "bb-app");
  if (!existsSync(join(pkg, "package.json"))) {
    log(`installing bb-app@${version} into ${dir}`);
    mkdirSync(dir, { recursive: true });
    execFileSync("npm", ["install", "--prefix", dir, `bb-app@${version}`, "--loglevel=error"], {
      stdio: "inherit",
      env,
      cwd: dir,
    });
  }
  return pkg;
}

/**
 * Read a private file the way the plugin reads key files: no symlink and no
 * group/world-writable directory (unless sticky) on the path, opened with
 * O_NOFOLLOW, and type, owner, and mode checked on the open descriptor.
 */
function readPrivateFile(file) {
  const absolute = resolve(file);
  const parts = absolute.split(sep).filter(Boolean).slice(0, -1);
  let current = sep;
  for (const [index, part] of parts.entries()) {
    current = join(current, part);
    const stat = lstatSync(current);
    if (stat.isSymbolicLink()) throw new Error(`${file}: ${current} is a symlink`);
    // The same rules as the plugin's key file reader (readRestrictedLocalFile).
    if (stat.uid !== 0 && stat.uid !== process.getuid()) {
      throw new Error(`${file}: ${current} is owned by another user`);
    }
    if ((stat.mode & 0o1000) === 0 && (stat.mode & 0o022) !== 0) {
      throw new Error(`${file}: ${current} is group- or world-writable`);
    }
    if (index === parts.length - 1 && (stat.mode & 0o002) !== 0) {
      throw new Error(`${file}: keep the keys file in a private directory, not directly in world-writable ${current}`);
    }
  }
  // O_NONBLOCK: a FIFO or device must not block before its type is checked.
  const fd = openSync(absolute, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    const mode = stat.mode & 0o7777;
    if (!stat.isFile() || stat.uid !== process.getuid() || (mode !== 0o600 && mode !== 0o400)) {
      throw new Error(`${file} must be a regular file owned by you with mode 0600 or 0400`);
    }
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}

/** Parse the keys file without echoing its values. */
function readKeysFile(file) {
  // Strict on purpose: a value is one bare token, so the key the check guards
  // is exactly the key the plugin sends (no quotes, inline comments, or spaces).
  const keys = {};
  const lines = readPrivateFile(file).split(/\r?\n/u);
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const match = /^([A-Z_][A-Z0-9_]*)=([A-Za-z0-9._~+/=-]{8,512})$/u.exec(trimmed);
    if (!match) {
      throw new Error(`${file}:${index + 1}: use NAME=value with a bare value (no quotes, spaces, or comments)`);
    }
    keys[match[1]] = match[2];
  }
  const known = {
    codex: keys.OMNIROUTE_API_KEY || undefined,
    claude: keys.OMNIROUTE_CLAUDE_KEY || undefined,
    antigravity: keys.GEMINI_API_KEY || undefined,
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

/**
 * --keep: a random nonce in the demo project's name and in the marker, so
 * tools/repo-images.mjs can tell this bb from any other before it writes.
 */
const keepNonce = keptNonce();
const DEMO_PROJECT = keptProjectName(keepNonce);
const MARKER = join(ROOT, "livecheck-report", KEPT_MARKER);
/** Set once the demo project exists: only then may --keep keep bb. */
let demoProjectCreated = false;
/** Set once bb was kept and its marker written: nothing stops it any more. */
let kept = false;

/**
 * The environment of the throwaway bb and its CLI: no variable that could
 * point them at real accounts or config (BB_*, provider variables, XDG_*)
 * and no proxy variable, then pointed at the fake HOME.
 */
function testEnv() {
  const env = passThroughEnv(process.env);
  env.BB_SERVER_URL = base;
  if (bb) {
    env.HOME = bb.home;
    env.XDG_CONFIG_HOME = join(bb.home, ".config");
    env.XDG_DATA_HOME = join(bb.home, ".local", "share");
    env.XDG_STATE_HOME = join(bb.home, ".local", "state");
    env.CODEX_HOME = join(bb.home, ".codex");
    env.CLAUDE_CONFIG_DIR = join(bb.home, ".claude");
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

/** True when something accepts TCP connections on 127.0.0.1:<p>. No HTTP is sent. */
function portInUse(p) {
  return new Promise((done) => {
    const socket = net.connect({ host: "127.0.0.1", port: p });
    const finish = (inUse) => {
      socket.destroy();
      done(inUse);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

async function startBb() {
  if ((await portInUse(port)) || (await portInUse(port + 1))) {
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
  closeSync(logFile);
  bb.pid = child.pid;
  child.on("exit", (code) => {
    bb.exited = code ?? "signal";
  });
  child.unref();
  log(`bb ${bbVersion} starting on ${base} (data in ${dataDir})`);
  for (let second = 0; second < 120; second += 1) {
    if (bb.exited !== null) throw new Error(`bb exited during start (${bb.exited})`);
    if (await portInUse(port)) {
      // A direct GET / on its own port: never through a proxy, never
      // following a redirect (refused), ready once bb serves its app page.
      let ready = false;
      try {
        ready = await bbServesApp(base);
      } catch (error) {
        if (/redirect/u.test(String(error))) throw error;
      }
      if (ready) return;
    }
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

/** True while anything of this run's bb is left: the launcher, its process group, or a listener. */
async function bbRemains() {
  let group = false;
  try {
    process.kill(-bb.pid, 0);
    group = true;
  } catch {}
  return alive(bb.pid) || group || (await portInUse(port)) || (await portInUse(port + 1));
}

let shutdownPromise = null;
/**
 * Stop bb and delete the run's files. Idempotent: every exit path, including
 * signals, awaits the same promise. Stops the whole process group even when
 * the launcher is already gone, and deletes the data directory only once the
 * server and host daemon ports are free. The fake HOME (which may hold keys)
 * is always deleted. Resolves to true when everything stopped.
 */
function shutdown() {
  shutdownPromise ??= (async () => {
    if (!bb) return true;
    try {
      execFileSync(process.execPath, [join(bb.app, "dist", "bb-app.js"), "stop", "--data-dir", bb.dataDir], {
        stdio: "ignore",
        timeout: 60_000,
        env: testEnv(),
      });
    } catch {}
    for (const signal of ["SIGTERM", "SIGKILL"]) {
      if (!(await bbRemains())) break;
      try {
        process.kill(-bb.pid, signal);
      } catch {}
      for (let i = 0; i < 20 && (await bbRemains()); i += 1) await sleep(500);
    }
    rmSync(bb.home, { recursive: true, force: true });
    if (await bbRemains()) {
      console.error(`[livecheck:bb] bb did not stop (ports ${port}/${port + 1}); its data stays in ${work}`);
      return false;
    }
    rmSync(work, { recursive: true, force: true });
    return true;
  })();
  return shutdownPromise;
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
  const results = [];
  for (const resource of listed.resources) {
    const result = await rpc("provider-usage.v1.getResource", { resourceId: resource.id, refresh: true });
    outputs.push(JSON.stringify(result));
    results.push({ resource, result, logicalId: resource.id.split("~")[0] });
  }
  return { listed, results };
}

/** Every log bb wrote during the run: server, host daemon, plugins, launcher. */
function bbLogFiles() {
  const files = [bb.logPath];
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile() && (/\.log(\.\d+)?$/u.test(entry.name) || path.includes(`${sep}logs${sep}`))) {
        files.push(path);
      }
    }
  };
  walk(bb.dataDir);
  return files;
}

async function checkNoLeaks(keys) {
  assertNoKeys(outputs.join("\n"), keys, "RPC output");
  assertNoKeys(await bbCli(["plugin", "config", PLUGIN_ID, "--json"]), keys, "plugin settings output");
  assertNoKeys(await bbCli(["plugin", "logs", PLUGIN_ID]), keys, "plugin logs");
  const files = bbLogFiles();
  for (const file of files) {
    assertNoKeys(readFileSync(file, "utf8"), keys, `bb log ${file.slice(work.length + 1)}`);
  }
  return files.length;
}

function describe(result) {
  const usage = result.usage;
  if (usage.status !== "ok") {
    return `${usage.status}${usage.message ? `: ${usage.message}` : ""}`;
  }
  const windows = usage.windows.map((w) => `${w.label} ${w.usedPercent}%`).join(", ");
  return `ok${usage.planLabel ? ` [${usage.planLabel}]` : ""}: ${windows || "no windows"}`;
}

/** Every summary line of the run, for --out. */
const reportLines = [];

function summary(lines) {
  reportLines.push(...lines);
  for (const line of lines) log(line);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      redactKeys(["### Live check on a throwaway bb", "", ...lines.map((line) => `- ${line}`), ""].join("\n"), keysInUse),
    );
  }
}

/** Run one verification; on failure, name the resource and what bb returned. */
function check(lines, label, result, verify) {
  assert.ok(result, `${label}: no such resource`);
  try {
    verify(result);
  } catch (error) {
    throw new Error(`${label} (${describe(result)}): ${error instanceof Error ? error.message : error}`);
  }
  lines.push(`${label}: ${describe(result)}`);
}

async function checkTestGateway(gateway) {
  const keyDir = join(bb.home, ".config", "bb", "livecheck");
  const extraTargets = KEY_FILE_TARGETS.map((target) => {
    const keyFile = join(keyDir, `${target.id}.key`);
    writePrivate(keyFile, `${target.key}\n`);
    return {
      id: target.id,
      adapter: "omniroute",
      providerId: target.providerId,
      gatewayProviderHint: target.gatewayProviderHint,
      label: `Live check: ${target.id}`,
      baseUrl: gateway.baseUrl,
      keyFile,
    };
  });

  const set = (key, value) => bbCli(["plugin", "config", PLUGIN_ID, "set", key, value]);
  await set("omnirouteBaseUrl", `${gateway.baseUrl}/v1`);
  await set("omnirouteCodexKey", KEYS.codex);
  await set("omnirouteAntigravityKey", KEYS.antigravity);
  // Claude Code has no secret setting: its key comes only from local discovery.
  await set("extraTargetsJson", JSON.stringify(extraTargets));
  await waitForRunning();

  const settings = await bbJson(["plugin", "config", PLUGIN_ID]);
  assert.deepEqual(settings.values?.omnirouteClaudeKey, { set: false }, "the Claude key must not come from settings");

  const sources = await bbJson(["plugin", "rpc", "list", "--method", "provider-usage.v1.listResources"]);
  assert.ok(JSON.stringify(sources).includes(PLUGIN_ID), "bb does not list the plugin as a provider-usage source");

  const before = gateway.requests.length;
  const listed = await rpc("provider-usage.v1.listResources", {});
  assert.equal(gateway.requests.length, before, "listResources must not contact the gateway");
  assert.equal(listed.label, "AI Gateway");
  assert.deepEqual(
    listed.resources.map((resource) => resource.id.split("~")[0]),
    [
      "omniroute:codex",
      "omniroute:claude-code",
      "omniroute:acp-antigravity",
      ...KEY_FILE_TARGETS.map((target) => target.id),
    ],
  );

  const { results } = await readAll();
  const byId = new Map(results.map(({ logicalId, result }) => [logicalId, result]));
  const lines = [];
  check(lines, "omniroute:codex (secret setting)", byId.get("omniroute:codex"), verifyCodex);
  check(lines, "omniroute:claude-code (local discovery)", byId.get("omniroute:claude-code"), verifyClaude);
  check(lines, "omniroute:acp-antigravity (secret setting)", byId.get("omniroute:acp-antigravity"), verifyAntigravity);
  for (const target of KEY_FILE_TARGETS) {
    check(lines, `${target.id} (key file)`, byId.get(target.id), (result) => verifyKeyFileTarget(result, target));
  }

  if (gateway.errors.length > 0) throw new Error(`the test gateway failed: ${gateway.errors[0]}`);
  const logFiles = await checkNoLeaks(Object.values(KEYS));
  lines.push(
    `no test key in RPC output, plugin settings, plugin logs, or ${logFiles} bb log file(s) (${gateway.requests.length} gateway requests)`,
  );
  summary(lines);
}

const PROVIDER_IDS = { codex: "codex", claude: "claude-code", antigravity: "acp-antigravity" };

async function checkRealGateway(keys, proxy) {
  const secrets = Object.values(keys).filter(Boolean);
  await waitForRunning();

  const { results } = await readAll();
  const expected = Object.keys(PROVIDER_IDS).filter((name) => keys[name]).map((name) => PROVIDER_IDS[name]);
  assert.deepEqual(
    results.map(({ resource }) => resource.providerId).sort(),
    [...expected].sort(),
    "every key in --keys-file must become exactly one resource of its provider",
  );
  const lines = [];
  for (const { resource, result } of results) {
    check(lines, resource.providerId, result, (r) =>
      assert.equal(r.usage.status, "ok", "a dedicated test key must read usage successfully"),
    );
  }
  const logFiles = await checkNoLeaks(secrets);
  lines.push(`no key in RPC output, plugin settings, plugin logs, or ${logFiles} bb log file(s) (${proxy.requests.length} gateway requests)`);
  if (proxy.rejected.length > 0) throw new Error(`the proxy refused a request: ${proxy.rejected[0]}`);
  if (proxy.errors.length > 0) throw new Error(`the proxy failed: ${proxy.errors[0]}`);
  // Each key in the file must itself have read /v1/me/status successfully:
  // a resource that is "ok" with another provider's key proves nothing.
  const served = [...proxy.served].map((key) => secrets.indexOf(key)).sort();
  const expectedKeys = [...new Set(secrets)].map((key) => secrets.indexOf(key)).sort();
  assert.deepEqual(served, expectedKeys, "every key in --keys-file must itself read /v1/me/status successfully");
  if (recordDir) await checkRecordings(keys, proxy, results, lines);
  summary(lines);
}

/**
 * --record: wait for every proxied request, stop recording, require the
 * sanitized /v1/me/status of every unique key and no refusal, replay the
 * recordings through the built plugin in the SDK's fake host, and only then
 * write them to the --record directory (all or nothing).
 */
async function checkRecordings(keys, proxy, results, lines) {
  await proxy.settled();
  proxy.stopRecording();
  if (proxy.recordErrors.length > 0) throw new Error(`a recording was refused: ${proxy.recordErrors[0]}`);
  const names = recordingNames(keys);
  const statusFiles = [...proxy.recordings.keys()].filter((file) => file.endsWith("-status.json")).sort();
  assert.deepEqual(
    statusFiles,
    [...new Set(names.values())].map((name) => `${name}-status.json`).sort(),
    "every key must have its /v1/me/status recorded",
  );
  const byProvider = {};
  for (const provider of Object.keys(PROVIDER_IDS)) {
    if (keys[provider]) byProvider[provider] = names.get(keys[provider]);
  }
  const replayed = await replayRecordings(proxy.recordings, byProvider, await import("../dist/server.js"));
  // One comparison time after the replay, for both readings.
  const nowMs = Date.now();
  for (const { resource, result } of results) {
    const diffs = replayDifferences(result, replayed[resource.providerId], proxy.recordingAliases.reverse(), nowMs);
    assert.deepEqual(diffs, [], `${resource.providerId}: the recording must replay the same reading`);
    lines.push(`${resource.providerId}: recording replays the same reading`);
  }
  // Anything that reached the proxy during the replay fails the run too.
  await proxy.settled();
  if (proxy.recordErrors.length > 0) throw new Error(`a recording was refused: ${proxy.recordErrors[0]}`);
  // Written only at the very end of a run that passed (publishIfPassed).
  recordingsToPublish = proxy.recordings;
}

let recordingsToPublish;

/**
 * --record, once everything else passed and bb is stopped: close the proxy,
 * check once more that nothing was refused, then publish. A failure here
 * fails the run.
 */
async function publishIfPassed(proxy) {
  if (!recordingsToPublish) return;
  await proxy.close();
  await proxy.settled();
  if (proxy.recordErrors.length > 0) throw new Error(`a recording was refused: ${proxy.recordErrors[0]}`);
  publishRecordings(recordingsToPublish);
  log(`${recordingsToPublish.size} sanitized recording(s) in ${recordDir}`);
  log("OK");
}

/**
 * Write the recordings to a private temporary directory next to --record and
 * move that directory into place with one rename (which replaces an empty
 * --record directory): either all recordings appear or none does.
 */
function publishRecordings(recordings) {
  checkRecordDir(recordDir);
  const parent = dirname(recordDir);
  mkdirSync(parent, { recursive: true });
  const staging = mkdtempSync(join(parent, ".record-"));
  try {
    for (const [file, { content }] of recordings) {
      writeFileSync(join(staging, file), content, { mode: 0o600, flag: "wx" });
    }
    renameSync(staging, recordDir);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

/** Recording name of each unique key: the first of codex, claude, antigravity (in that fixed order) that uses it. */
function recordingNames(keys) {
  const names = new Map();
  for (const provider of Object.keys(PROVIDER_IDS)) {
    const key = keys[provider];
    if (key && !names.has(key)) names.set(key, provider);
  }
  return names;
}

// ---------------------------------------------------------------------------

/** The demo project of a kept bb: a git repository in the run's directory. */
async function createDemoProject() {
  const repo = join(work, "demo");
  mkdirSync(repo, { mode: 0o700 });
  // git gets the allow-listed environment only (no GIT_* or proxy variable
  // of this machine), the fake HOME, no system config, and a neutral identity.
  const identity = { name: "Live check", email: "livecheck@example.com" };
  const gitEnv = {
    ...allowListed(process.env),
    HOME: bb.home,
    XDG_CONFIG_HOME: join(bb.home, ".config"),
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: identity.name,
    GIT_AUTHOR_EMAIL: identity.email,
    GIT_COMMITTER_NAME: identity.name,
    GIT_COMMITTER_EMAIL: identity.email,
  };
  const git = (...args) => execFileSync("git", args, { cwd: repo, env: gitEnv, stdio: "ignore" });
  git("init", "-q");
  writeFileSync(join(repo, "README.md"), "# Demo\n\nA tiny project for the live check.\n");
  git("add", "README.md");
  git("commit", "-qm", "Initial commit");
  // The host daemon connects a little after the server answers.
  let machine;
  for (let second = 0; second < 60 && machine === undefined; second += 1) {
    const machines = await bbJson(["machine", "list"]);
    machine = machines.find((entry) => entry.status === "connected")?.id;
    if (machine === undefined) await sleep(1000);
  }
  assert.ok(typeof machine === "string", "the throwaway bb has no connected machine");
  const project = await bbJson(["project", "create", "--name", DEMO_PROJECT, "--root", repo, "--machine", machine]);
  assert.ok(typeof project.id === "string" && project.id !== "", "bb project create returned no id");
  demoProjectCreated = true;
  log(`--keep: demo project ${DEMO_PROJECT}`);
}

/**
 * The end of a passed --keep run: write the marker if bb still serves, or
 * stop bb and remove its directory. Returns true when bb was kept.
 */
async function keepBb() {
  const launcher = bb;
  const serving = {
    base,
    dataDir: launcher.dataDir,
    get launcherExited() {
      return launcher.exited === null ? null : String(launcher.exited);
    },
    stop: shutdown,
  };
  try {
    mkdirSync(dirname(MARKER), { recursive: true, mode: 0o700 });
  } catch {} // keepOrStop() then fails to write and stops bb.
  const result = await keepOrStop(serving, MARKER, {
    version: 1,
    base,
    port,
    work,
    dataDir: launcher.dataDir,
    home: launcher.home,
    app: launcher.app,
    nonce: keepNonce,
    project: { name: DEMO_PROJECT, path: join(work, "demo") },
  });
  for (const problem of result.problems) console.error(`[livecheck:bb] ${problem}`);
  return result.kept;
}

let exiting = false;
for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
  process.on(signal, () => {
    if (exiting || kept) return;
    exiting = true;
    shutdown().finally(() => process.exit(128 + (signal === "SIGINT" ? 2 : signal === "SIGTERM" ? 15 : 1)));
  });
}

let failed = false;

let gateway = null;
try {
  for (const file of ["server.js", "server.meta.json"]) {
    if (!existsSync(join(ROOT, "dist", file))) throw new Error(`dist/${file} is missing; run npm run build first`);
  }
  let keys;
  if (realMode) {
    keys = readKeysFile(values["keys-file"]);
    keysInUse = Object.values(keys).filter(Boolean);
    // The plugin talks to a local proxy that forwards only OmniRoute's
    // self-service paths to the real gateway, never follows redirects, and
    // refuses any key that is not in the keys file.
    gateway = await startMockOmniRoute({
      upstream: gatewayUrl,
      secrets: keysInUse,
      ...(recordDir ? { recordNames: recordingNames(keys) } : {}),
    });
  } else {
    gateway = await startMockOmniRoute({ routes: ROUTES });
  }
  await startBb();
  if (values.keep) await createDemoProject();

  // Keys for local discovery go into the fake HOME before the plugin starts,
  // never onto a command line.
  const env = [`OMNIROUTE_BASE_URL=${gateway.baseUrl}`];
  if (realMode && keys.codex) env.push(`OMNIROUTE_API_KEY=${keys.codex}`);
  if (realMode && keys.antigravity) env.push(`GEMINI_API_KEY=${keys.antigravity}`);
  writePrivate(join(bb.home, ".config", "bb", "omniroute-runtime.env"), env.join("\n") + "\n");
  const claudeKey = realMode ? keys.claude : KEYS.claude;
  if (claudeKey) writePrivate(join(bb.home, ".config", "bb", "omniroute-claude.key"), `${claudeKey}\n`);

  await bbCli(["plugin", "install", ROOT, "--yes"]);
  assert.ok(await pluginEntry(), "the plugin is not installed in the test bb");
  log("plugin installed from", ROOT);
  if (realMode) await checkRealGateway(keys, gateway);
  else await checkTestGateway(gateway);
  if (bb.exited !== null) throw new Error(`the bb launcher exited unexpectedly (${bb.exited})`);
  // With --record, OK follows the recordings (publishIfPassed).
  if (!recordDir) log("OK");
} catch (error) {
  failed = true;
  const message = error instanceof Error ? error.message : String(error);
  console.error("[livecheck:bb] FAILED:", redactKeys(message, keysInUse));
  if (bb && existsSync(bb.logPath)) {
    console.error(redactKeys(readFileSync(bb.logPath, "utf8").split("\n").slice(-10).join("\n"), keysInUse));
  }
} finally {
  if (values.keep && bb && !exiting && !failed && demoProjectCreated) {
    if (await keepBb()) {
      kept = true;
      log(`bb is still running on ${base} (data in ${work}); the test gateway ends with this run`);
      log(`marker for npm run repo-images: ${MARKER}`);
      // A clean environment: BB_CLI would re-exec into the working bb's CLI.
      log(`stop it with: env -i PATH="$PATH" HOME=${bb.home} ${process.execPath} ${join(bb.app, "dist", "bb-app.js")} stop --data-dir ${bb.dataDir}`);
    } else {
      failed = true;
    }
  } else {
    if (values.keep && bb && !exiting) log("--keep: the run failed, so bb is stopped and no marker is written");
    if (!(await shutdown())) failed = true;
  }
  if (!failed && gateway) {
    try {
      await publishIfPassed(gateway);
    } catch (error) {
      failed = true;
      const message = error instanceof Error ? error.message : String(error);
      console.error("[livecheck:bb] FAILED:", redactKeys(message, keysInUse));
    }
  }
  await gateway?.close();
  if (values.out) writeReport(failed);
}
if (!exiting) process.exit(failed ? 1 : 0);
