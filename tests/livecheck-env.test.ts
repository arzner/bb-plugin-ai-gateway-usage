// tools/livecheck-env.mjs and tools/livecheck-bb.mjs: no proxy and no remote
// browser. livecheck:bb refuses NODE_USE_ENV_PROXY and remote-browser
// variables before any network call, removes the other proxy variables from
// what it passes on, and probes bb directly, without following redirects.

import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

// @ts-expect-error -- plain ESM tool module without type declarations
import { bbServesApp, directGet, guardNetworkEnv, npmConfigFiles, npmEnv, passThroughEnv, usesEnvProxyOption } from "../tools/livecheck-env.mjs";
// @ts-expect-error -- plain ESM tool module without type declarations
import { directUpstreamGet } from "../tools/mock-omniroute.mjs";
import { ON_WINDOWS } from "./helpers/platform.js";

const itPosix = it.skipIf(ON_WINDOWS);

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PROXY = /^(NODE_USE_ENV_PROXY|NODE_OPTIONS|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/iu;
const REMOTE = /^(SELENIUM_REMOTE_|PW_TEST_CONNECT_|PLAYWRIGHT_)/u;

/** A local server; `hits` counts its connections. */
async function server(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const http = createServer(handler);
  let hits = 0;
  http.on("connection", () => (hits += 1));
  http.on("connect", (_req, socket: Socket) => socket.end("HTTP/1.1 502 Bad Gateway\r\ncontent-length: 0\r\n\r\n"));
  await new Promise<void>((resolve) => http.listen(0, "127.0.0.1", () => resolve()));
  return {
    port: (http.address() as AddressInfo).port,
    hits: () => hits,
    reset: () => (hits = 0),
    close: () =>
      new Promise<void>((resolve) => {
        http.closeAllConnections();
        http.close(() => resolve());
      }),
  };
}

/** This process's environment without proxy and remote-browser variables. */
function baselineEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && !PROXY.test(name) && !REMOTE.test(name)) env[name] = value;
  }
  return env;
}

function runNode(args: string[], env: Record<string, string | undefined>): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
  return new Promise((resolve) => child.on("exit", (code) => resolve({ code, stdout, stderr })));
}

describe("guardNetworkEnv", () => {
  it("removes proxy variables in any case and keeps everything else", () => {
    const env: Record<string, string> = { http_proxy: "x", HTTPS_PROXY: "y", All_Proxy: "z", no_proxy: "w", PATH: "/usr/bin" };
    expect(guardNetworkEnv(env)).toEqual({ refused: null, removed: ["All_Proxy", "HTTPS_PROXY", "http_proxy", "no_proxy"] });
    expect(env).toEqual({ PATH: "/usr/bin" });
  });

  it("refuses the --use-env-proxy option on the command line and in NODE_OPTIONS", () => {
    expect(usesEnvProxyOption(["--use-env-proxy"], undefined)).toBe(true);
    expect(usesEnvProxyOption([], "--max-old-space-size=4096 --use-env-proxy")).toBe(true);
    expect(usesEnvProxyOption(["--no-warnings"], "--max-old-space-size=4096")).toBe(false);
    expect(guardNetworkEnv({ PATH: "/usr/bin" }, ["--use-env-proxy"]).refused).toMatch(/--use-env-proxy/u);
    expect(guardNetworkEnv({ NODE_OPTIONS: "--use-env-proxy" }, []).refused).toMatch(/--use-env-proxy/u);
    expect(guardNetworkEnv({ NODE_OPTIONS: "--no-warnings" }, []).refused).toBeNull();
  });

  it("refuses NODE_USE_ENV_PROXY and remote-browser variables", () => {
    expect(guardNetworkEnv({ NODE_USE_ENV_PROXY: "1", HTTP_PROXY: "x" }).refused).toMatch(/NODE_USE_ENV_PROXY/u);
    const env: Record<string, string> = { SELENIUM_REMOTE_URL: "http://grid", PATH: "/usr/bin" };
    expect(guardNetworkEnv(env).refused).toMatch(/SELENIUM_REMOTE_URL.*remote browser/u);
    expect(env).toEqual({ PATH: "/usr/bin" });
  });
});

describe("passThroughEnv", () => {
  it("drops provider, bb, XDG and proxy variables", () => {
    expect(
      passThroughEnv({
        PATH: "/usr/bin",
        LANG: "C.UTF-8",
        BB_SERVER_URL: "http://127.0.0.1:38886",
        OPENAI_API_KEY: "sk-real",
        XDG_CONFIG_HOME: "/home/someone/.config",
        https_proxy: "http://proxy",
        NO_PROXY: "localhost",
      }),
    ).toEqual({ PATH: "/usr/bin", LANG: "C.UTF-8" });
  });
});

describe("npmEnv", () => {
  it("passes no npm_config_* or proxy of this machine and gives npm its own HOME and cache", () => {
    const env = npmEnv(
      { PATH: "/usr/bin", HOME: "/home/someone", npm_config_proxy: "http://proxy", npm_config_https_proxy: "http://proxy", npm_config_registry: "http://registry", HTTPS_PROXY: "http://proxy" },
      "/cache/x",
      "/home/someone",
    );
    expect(env).toEqual({
      PATH: "/usr/bin",
      HOME: path.join("/cache/x", "npm-home"),
      npm_config_cache: path.join("/cache/x", "npm-cache"),
      npm_config_userconfig: path.join("/cache/x", "npm-home", ".npmrc"),
      npm_config_globalconfig: path.join("/cache/x", "npm-globalconfig"),
      npm_config_update_notifier: "false",
      npm_config_fund: "false",
      npm_config_audit: "false",
    });
  });

  itPosix("keeps npm away from a proxy in the environment, the real ~/.npmrc and the global npmrc", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "livecheck-npm-env-"));
    try {
      const realHome = path.join(dir, "real-home");
      mkdirSync(realHome);
      writeFileSync(path.join(realHome, ".npmrc"), "proxy=http://127.0.0.1:9/\nhttps-proxy=http://127.0.0.1:9/\n");
      // Stands in for npm's installation-wide etc/npmrc.
      const globalRc = path.join(dir, "global-npmrc");
      writeFileSync(globalRc, "proxy=http://127.0.0.1:8/\nhttps-proxy=http://127.0.0.1:8/\n");
      const source = { ...baselineEnv(), HOME: realHome, npm_config_proxy: "http://127.0.0.1:9/", npm_config_https_proxy: "http://127.0.0.1:9/" };
      const get = (env: Record<string, string>, name: string) =>
        spawnSync("npm", ["config", "get", name], { env, cwd: dir, encoding: "utf8" }).stdout.trim();
      // The control: npm with this environment as is would use the proxy.
      expect(get(source, "proxy")).toBe("http://127.0.0.1:9/");
      // ... and so would npm reading the global npmrc.
      const { npm_config_proxy: _p, npm_config_https_proxy: _h, ...withoutVariables } = source;
      expect(get({ ...withoutVariables, HOME: dir, npm_config_globalconfig: globalRc }, "proxy")).toBe("http://127.0.0.1:8/");
      const cache = path.join(dir, "cache");
      const env = npmEnv({ ...source, npm_config_globalconfig: globalRc }, cache, realHome);
      mkdirSync(env.HOME!, { recursive: true });
      const files = npmConfigFiles(cache);
      for (const file of [files.user, files.global]) writeFileSync(file, "");
      expect(get(env, "proxy")).toBe("null");
      expect(get(env, "https-proxy")).toBe("null");
      expect(get(env, "globalconfig")).toBe(files.global);
      expect(get(env, "userconfig")).toBe(files.user);
      expect(get(env, "cache")).toBe(path.join(cache, "npm-cache"));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("the readiness probe", () => {
  it("is ready only for a 200 HTML page, refuses a redirect without following it", async () => {
    const elsewhere = await server((_req, res) => res.end("elsewhere"));
    let reply: [number, Record<string, string>] = [200, { "content-type": "text/html; charset=utf-8" }];
    const target = await server((_req, res) => {
      res.writeHead(...reply);
      res.end("<!doctype html>");
    });
    const origin = `http://127.0.0.1:${target.port}`;
    try {
      expect(await bbServesApp(origin)).toBe(true);
      reply = [200, { "content-type": "application/json" }];
      expect(await bbServesApp(origin)).toBe(false);
      reply = [503, { "content-type": "text/html" }];
      expect(await bbServesApp(origin)).toBe(false);
      reply = [302, { location: `http://127.0.0.1:${elsewhere.port}/` }];
      await expect(bbServesApp(origin)).rejects.toThrow(/redirect \(302\); refused/u);
      reply = [307, { location: "http://127.0.0.1:38886/" }];
      await expect(bbServesApp(origin)).rejects.toThrow(/redirect \(307\); refused/u);
      expect(elsewhere.hits()).toBe(0);
      expect(await directGet(origin)).toEqual({ status: 307, contentType: "" });
    } finally {
      await target.close();
      await elsewhere.close();
    }
  });

  it("never goes through Node's env proxy: the proxy gets 0 connections", async () => {
    const proxy = await server((_req, res) => {
      res.writeHead(502);
      res.end("env proxy");
    });
    const paths: string[] = [];
    const target = await server((req, res) => {
      paths.push(req.url ?? "");
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html>");
    });
    const env = {
      ...baselineEnv(),
      NODE_USE_ENV_PROXY: "1",
      HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
      http_proxy: `http://127.0.0.1:${proxy.port}`,
    };
    const child = (mode: string) => runNode([path.join(ROOT, "tests", "helpers", "env-proxy-child.mjs"), mode, String(target.port)], env);
    try {
      // The control proves the env proxy is active in such a Node: a global fetch() goes there.
      expect((await child("control")).code).toBe(0);
      expect(proxy.hits()).toBeGreaterThan(0);
      expect(paths).toEqual([]);
      proxy.reset();
      const probe = await child("probe");
      expect(probe.code).toBe(0);
      expect(JSON.parse(probe.stdout.trim().split("\n").at(-1) ?? "{}")).toEqual({ probe: true });
      expect(proxy.hits()).toBe(0);
      expect(paths).toEqual(["/"]);
    } finally {
      await target.close();
      await proxy.close();
    }
  });
});

describe("the test gateway's real-gateway mode", () => {
  it("ends a request to an upstream that trickles bytes at the overall deadline", async () => {
    const timers = new Set<NodeJS.Timeout>();
    const upstream = await server((_req, res) => {
      res.writeHead(200, { "content-type": "application/json" });
      // A byte every 100 ms: the socket is never idle long enough for its own timeout.
      const timer = setInterval(() => res.write(" "), 100);
      timers.add(timer);
      res.on("close", () => clearInterval(timer));
    });
    try {
      const started = Date.now();
      await expect(directUpstreamGet(`http://127.0.0.1:${upstream.port}`, "/v1/me/status", {}, { timeoutMs: 600 })).rejects.toThrow();
      const elapsed = Date.now() - started;
      expect(elapsed).toBeGreaterThanOrEqual(500);
      expect(elapsed).toBeLessThan(3000);
    } finally {
      for (const timer of timers) clearInterval(timer);
      await upstream.close();
    }
  });

  it("reaches the real gateway directly, never through Node's env proxy", async () => {
    const proxy = await server((_req, res) => {
      res.writeHead(502);
      res.end("env proxy");
    });
    const paths: string[] = [];
    const upstream = await server((req, res) => {
      paths.push(req.url ?? "");
      res.writeHead(200, { "content-type": "application/json" });
      res.end("{}");
    });
    try {
      const run = await runNode([path.join(ROOT, "tests", "helpers", "env-proxy-child.mjs"), "upstream", String(upstream.port)], {
        ...baselineEnv(),
        NODE_USE_ENV_PROXY: "1",
        HTTP_PROXY: `http://127.0.0.1:${proxy.port}`,
        http_proxy: `http://127.0.0.1:${proxy.port}`,
      });
      expect(run.code).toBe(0);
      expect(JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "{}")).toEqual({ upstream: 200, served: 1 });
      expect(paths).toEqual(["/v1/me/status"]);
      expect(proxy.hits()).toBe(0);
    } finally {
      await upstream.close();
      await proxy.close();
    }
  });
});

describe("livecheck:bb", () => {
  it.each([
    ["NODE_USE_ENV_PROXY", "1"],
    ["SELENIUM_REMOTE_URL", "http://127.0.0.1:1/wd/hub"],
    ["PW_TEST_CONNECT_WS_ENDPOINT", "ws://127.0.0.1:1/"],
    ["NODE_OPTIONS", "--use-env-proxy"],
  ])("refuses to run with %s set, before any network call", async (name, value) => {
    const proxy = await server((_req, res) => res.end("env proxy"));
    try {
      // A missing bb-app and an unused port: even a broken guard could not start a bb here.
      const run = await runNode(
        [path.join(ROOT, "tools", "livecheck-bb.mjs"), "--port", "39970", "--bb-app", path.join(ROOT, "no-such-bb-app")],
        { ...baselineEnv(), [name]: value, HTTP_PROXY: `http://127.0.0.1:${proxy.port}` },
      );
      expect(run.code).toBe(1);
      expect(run.stderr).toContain(`refusing to run with ${name === "NODE_OPTIONS" ? value : name} set`);
      expect(proxy.hits()).toBe(0);
    } finally {
      await proxy.close();
    }
  });

  it("refuses to run with node --use-env-proxy, before any network call", async () => {
    const proxy = await server((_req, res) => res.end("env proxy"));
    try {
      const run = await runNode(
        ["--use-env-proxy", path.join(ROOT, "tools", "livecheck-bb.mjs"), "--port", "39970", "--bb-app", path.join(ROOT, "no-such-bb-app")],
        { ...baselineEnv(), HTTP_PROXY: `http://127.0.0.1:${proxy.port}` },
      );
      expect(run.code).toBe(1);
      expect(run.stderr).toContain("refusing to run with --use-env-proxy set");
      expect(proxy.hits()).toBe(0);
    } finally {
      await proxy.close();
    }
  });
});
