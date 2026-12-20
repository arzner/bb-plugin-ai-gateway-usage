import type { GatewayUsageResult } from "../adapters/types.js";

/**
 * Matching configured keys in text the plugin is about to show, so that no
 * gateway response (buggy or hostile) can make a key appear in the Provider
 * usage card, verbatim or reformatted. Keys are compared locally only.
 */

export const KEY_ECHO_MESSAGE =
  "The gateway echoed a configured virtual key in its response; the reading is withheld.";

/** Lowercase letters and digits only, so `sk-Abc_1` and `Sk Abc 1` compare equal. */
export function normalizeForKeyMatch(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/gu, "");
}

function keyTokens(value: string): string[] {
  return value
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((token) => token.length > 0);
}

/**
 * Keys with at least this many letters and digits match anywhere in text
 * after normalizing case and separators. Shorter keys match only as whole
 * tokens, so they never match inside an ordinary word (`wee` in `weekly`).
 */
const MIN_SUBSTRING_KEY_MATCH = 8;
/**
 * The plugin's own output is checked for keys with at least this many letters
 * and digits; shorter ones could equal its own wording (`weekly`, `limit`).
 */
export const MIN_OUTPUT_KEY_MATCH = 12;

/**
 * True when `text` carries one of the keys, also reformatted (case and
 * separators changed, as the plan formatter does):
 * - a key of 8+ normalized characters: anywhere in the normalized text
 *   (`devsk-abc-12345`, `Sk Abc Def 1234`);
 * - a shorter key: as whole consecutive tokens of the text whose letters and
 *   digits equal the key's (`Sk A1b`, `skA1b`, `sk a 1b` for `sk-A1b`).
 */
export function textContainsKey(
  text: string,
  keys: readonly string[],
): boolean {
  const textTokens = keyTokens(text);
  const normalizedText = textTokens.join("");
  return keys.some((key) => {
    const normalizedKey = normalizeForKeyMatch(key);
    if (normalizedKey.length === 0) {
      return key.length > 0 && text.includes(key);
    }
    if (normalizedKey.length >= MIN_SUBSTRING_KEY_MATCH) {
      return normalizedText.includes(normalizedKey);
    }
    for (let start = 0; start < textTokens.length; start += 1) {
      let joined = "";
      for (let end = start; end < textTokens.length && joined.length < normalizedKey.length; end += 1) {
        joined += textTokens[end];
      }
      if (joined === normalizedKey) {
        return true;
      }
    }
    return false;
  });
}

/** A run of this many normalized key characters inside a plan name is a leak. */
const PLAN_KEY_FRAGMENT = 8;

/** True when `text` contains a run of 8+ normalized characters of one of the keys. */
export function containsKeyFragment(text: string, keys: readonly string[]): boolean {
  const normalizedText = normalizeForKeyMatch(text);
  return keys.some((key) => {
    const normalizedKey = normalizeForKeyMatch(key);
    for (let i = 0; i + PLAN_KEY_FRAGMENT <= normalizedKey.length; i += 1) {
      if (normalizedText.includes(normalizedKey.slice(i, i + PLAN_KEY_FRAGMENT))) {
        return true;
      }
    }
    return false;
  });
}

/**
 * True when a reading the plugin is about to show carries one of the keys of
 * 12+ normalized characters in a text it displays (plan label, message,
 * window labels, models, ids): catches a key re-assembled from several
 * gateway fields after formatting, and readings cached before a key changed.
 */
export function readingShowsKey(
  result: GatewayUsageResult,
  keys: readonly string[],
): boolean {
  const usage = result.usage;
  // The plan part of the badge (before the spend) may also not carry a run of
  // a key configured after the reading was made.
  const plan = (usage.planLabel ?? "").replace(/(?:^| · )7d ≥?\$[\d.]+$/u, "");
  if (plan.length > 0 && containsKeyFragment(plan, keys)) {
    return true;
  }
  const longKeys = keys.filter(
    (key) => normalizeForKeyMatch(key).length >= MIN_OUTPUT_KEY_MATCH,
  );
  if (longKeys.length === 0) {
    return false;
  }
  const texts: string[] = [usage.planLabel ?? ""];
  if (usage.status === "ok") {
    for (const window of usage.windows) {
      texts.push(window.id, window.label, window.model ?? "");
    }
  } else if ("message" in usage && typeof usage.message === "string") {
    texts.push(usage.message);
  }
  return texts.some((text) => textContainsKey(text, longKeys));
}
