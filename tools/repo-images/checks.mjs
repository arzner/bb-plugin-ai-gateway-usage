/**
 * Pure parts of tools/repo-images.mjs: which bb it may talk to, what may not
 * appear on an image.
 */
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

// Shared with tools/livecheck-bb.mjs.
export { allowListed, PROXY_ENV, proxyVariables, REMOTE_BROWSER_ENV, remoteBrowserVariables } from "../livecheck-env.mjs";
