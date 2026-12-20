/**
 * Pure parts of tools/repo-images.mjs: which bb it may talk to, what may not
 * appear on an image, and which variables it refuses or removes.
 */
import { homedir } from "node:os";
import { delimiter, join, resolve, sep } from "node:path";

/** Ports of the bb you work in (38886 server, 38887 host daemon) and the one below them. Never captured. */
export const REFUSED_PORTS = new Set([38885, 38886, 38887]);

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/**
 * The origin of the throwaway bb to capture: a loopback `http://` URL with an
 * explicit port that is not one of `REFUSED_PORTS`.
 */
export function checkBase(raw) {
  if (raw === undefined || raw === "") {
    throw new Error("--base <url> of a running throwaway bb is required (npm run livecheck:bb -- --keep)");
  }
  let url;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`--base is not a URL: ${raw}`);
  }
  if (url.protocol !== "http:") throw new Error(`--base must be an http:// URL of a throwaway bb, not ${url.protocol}`);
  if (!LOOPBACK.has(url.hostname)) {
    throw new Error(`--base must be a loopback address (127.0.0.1, localhost or [::1]), not ${url.hostname}`);
  }
  const port = Number(url.port);
  if (url.port === "" || !Number.isInteger(port)) throw new Error("--base needs an explicit port, e.g. http://127.0.0.1:39906");
  if (REFUSED_PORTS.has(port)) {
    throw new Error(
      `port ${port} belongs to the bb you work in (38885-38887 are refused); start a throwaway bb with npm run livecheck:bb -- --keep`,
    );
  }
  return { origin: url.origin, port };
}

/**
 * Values that must never be on an image: the machine's name, the user's
 * name, home directory and git identity, the demo gateway's address and
 * keys, and temporary paths. Short or empty values are dropped: a two-letter
 * user name would match ordinary words.
 */
export function privateValues(values) {
  const kept = values.map((value) => value?.trim() ?? "").filter((value) => value.length >= 4);
  return [...new Set(kept)];
}

/** The private values found in `text` (case-insensitive), in the order of `needles`. */
export function findPrivate(text, needles) {
  const haystack = text.toLowerCase();
  return needles.filter((needle) => haystack.includes(needle.toLowerCase()));
}

/**
 * Variables that make Playwright drive a browser somewhere else (a Selenium
 * grid, a remote endpoint, another Chrome) instead of the local one it
 * launches with our isolation.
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

/** Variables passed to the bb CLI and Chrome; everything else (BB_*, provider keys, XDG_*, GIT_*, ...) is dropped. */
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
