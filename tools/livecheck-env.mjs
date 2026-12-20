/**
 * The network environment of the live check and repo-images: variables that
 * would send their requests through a proxy or drive a remote browser, the
 * environment their child processes get, and a direct readiness probe that
 * never goes through a proxy and never follows a redirect.
 */
import { Agent, request } from "node:http";
import { homedir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";

/**
 * Variables that make Playwright drive a browser somewhere else (a Selenium
 * grid, a remote endpoint, another Chrome) instead of a local one.
 */
export const REMOTE_BROWSER_ENV =
  /^(SELENIUM_REMOTE_[A-Z0-9_]*|PW_TEST_CONNECT_[A-Z0-9_]*|PW_TEST_REUSE_CONTEXT|PLAYWRIGHT_SERVICE_[A-Z0-9_]*|PLAYWRIGHT_CONNECT_[A-Z0-9_]*|PLAYWRIGHT_WS_ENDPOINT|PW_CHROMIUM_ATTACH_TO_OTHER)$/u;

/** The names of remote-browser variables that are set in `env`. */
export function remoteBrowserVariables(env) {
  return Object.keys(env)
    .filter((name) => REMOTE_BROWSER_ENV.test(name) && env[name] !== undefined)
    .sort();
}

/** Proxy variables of Node's env proxy (Node 24) and of the tools it starts, in any case. */
export const PROXY_ENV = /^(NODE_USE_ENV_PROXY|HTTPS?_PROXY|ALL_PROXY|NO_PROXY)$/iu;

/** The names of proxy variables that are set in `env`. */
export function proxyVariables(env) {
  return Object.keys(env)
    .filter((name) => PROXY_ENV.test(name) && env[name] !== undefined)
    .sort();
}

/** True when Node's `--use-env-proxy` option is in `execArgv` or in `NODE_OPTIONS`. */
export function usesEnvProxyOption(execArgv, nodeOptions) {
  const option = (arg) => arg === "--use-env-proxy" || arg.startsWith("--use-env-proxy=");
  return execArgv.some(option) || (nodeOptions ?? "").split(/\s+/u).some(option);
}

/**
 * Run first, before any network call: refuses (returns an error message for)
 * remote-browser variables, NODE_USE_ENV_PROXY and the `--use-env-proxy`
 * option (on the command line or in NODE_OPTIONS), which take effect when
 * Node starts and cannot be undone, and removes the other proxy variables
 * from `env` (process.env by default). Returns { refused, removed }.
 */
export function guardNetworkEnv(env = process.env, execArgv = process.execArgv) {
  const remote = remoteBrowserVariables(env);
  for (const name of remote) delete env[name];
  if (remote.length > 0) {
    return { refused: `refusing to run with ${remote.join(", ")} set: Playwright would use a remote browser`, removed: [] };
  }
  if (env.NODE_USE_ENV_PROXY !== undefined) {
    return { refused: "refusing to run with NODE_USE_ENV_PROXY set: Node would send its requests through a proxy", removed: [] };
  }
  if (usesEnvProxyOption(execArgv, env.NODE_OPTIONS)) {
    return { refused: "refusing to run with --use-env-proxy set: Node would send its requests through a proxy", removed: [] };
  }
  const removed = proxyVariables(env);
  for (const name of removed) delete env[name];
  return { refused: null, removed };
}

/** Variables that could point a throwaway bb or its providers at real accounts or config. */
export const ISOLATED_ENV = /^(BB_|CODEX_|CLAUDE_|ANTHROPIC_|OPENAI_|GEMINI_|GOOGLE_|OMNIROUTE_|XDG_CONFIG_|XDG_DATA_|XDG_STATE_)/u;

/** `source` without ISOLATED_ENV and proxy variables: the base environment of the live check's bb and CLI. */
export function passThroughEnv(source) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && !ISOLATED_ENV.test(key) && !PROXY_ENV.test(key)) env[key] = value;
  }
  return env;
}

/** Variables passed to the bb CLI, Chrome and git; everything else (BB_*, provider keys, XDG_*, GIT_*, proxies, ...) is dropped. */
const KEPT_ENV = /^(PATH|LANG|LANGUAGE|LC_[A-Z_]+|TZ|TMPDIR|TEMP|TMP|SHELL|USER|LOGNAME|TERM|CI)$/u;

/** The allow-listed variables, with every directory of the real ~/.bb removed from PATH. */
export function allowListed(source, realHome = homedir()) {
  const env = {};
  for (const [key, value] of Object.entries(source)) {
    if (value !== undefined && KEPT_ENV.test(key)) env[key] = value;
  }
  // No directory of the real ~/.bb on PATH: nothing may find the working bb's CLI.
  const realBb = join(realHome, ".bb");
  if (env.PATH !== undefined) {
    env.PATH = env.PATH.split(delimiter)
      .filter((entry) => entry !== "" && resolve(entry) !== realBb && !resolve(entry).startsWith(realBb + sep))
      .join(delimiter);
  }
  return env;
}

/**
 * The environment of npm when the live check installs bb-app: the
 * allow-listed variables only (no npm_config_* of this machine, such as a
 * proxy), its own HOME and npm cache under `cache`, and user and global
 * config files of its own (`npmConfigFiles()`), so neither the real
 * ~/.npmrc nor npm's installation-wide etc/npmrc applies. The caller
 * creates those files empty.
 */
/** The user and global npm config files of the live check's npm, both kept empty. */
export function npmConfigFiles(cache) {
  return { user: join(cache, "npm-home", ".npmrc"), global: join(cache, "npm-globalconfig") };
}

export function npmEnv(source, cache, realHome = homedir()) {
  return {
    ...allowListed(source, realHome),
    HOME: join(cache, "npm-home"),
    npm_config_cache: join(cache, "npm-cache"),
    npm_config_userconfig: npmConfigFiles(cache).user,
    npm_config_globalconfig: npmConfigFiles(cache).global,
    npm_config_update_notifier: "false",
    npm_config_fund: "false",
    npm_config_audit: "false",
  };
}

/**
 * `GET <path>` on `origin` over a direct connection of its own (never the
 * global agent or fetch(), which Node 24 routes through HTTP_PROXY with
 * NODE_USE_ENV_PROXY), without following anything. Resolves to
 * { status, contentType }.
 */
export function directGet(origin, path = "/", timeoutMs = 2000) {
  const url = new URL(origin);
  if (url.protocol !== "http:") return Promise.reject(new Error(`${origin} is not an http:// origin`));
  const agent = new Agent({ keepAlive: false });
  return new Promise((resolvePromise, reject) => {
    const req = request({ host: url.hostname, port: url.port, path, method: "GET", agent, timeout: timeoutMs }, (answer) => {
      answer.resume();
      resolvePromise({ status: answer.statusCode ?? 0, contentType: String(answer.headers["content-type"] ?? "") });
    });
    req.on("timeout", () => req.destroy(new Error(`${origin} did not answer ${path} within ${timeoutMs} ms`)));
    req.on("error", reject);
    req.end();
  }).finally(() => agent.destroy());
}

/**
 * Whether a starting bb on `origin` serves its app: `GET /` answers 200 with
 * an HTML page. A redirect is refused (it would lead elsewhere); anything
 * else means "not yet".
 */
export async function bbServesApp(origin, timeoutMs = 2000) {
  const { status, contentType } = await directGet(origin, "/", timeoutMs);
  if (status >= 300 && status < 400) throw new Error(`${origin} answers / with a redirect (${status}); refused`);
  return status === 200 && /^text\/html\b/iu.test(contentType);
}
