/**
 * Chrome for tools/repo-images.mjs, unable to reach anything but the guard
 * proxy: every request, loopback included (`<-loopback>`), WebSockets
 * included (CONNECT), goes to the proxy, which only forwards to the verified
 * bb. Service workers are blocked, and a context route aborts any other
 * origin before it reaches the network stack at all.
 *
 * Import this module only after remote-browser variables were refused and
 * removed (checks.mjs `remoteBrowserVariables`): Playwright reads them.
 */
import { chromium } from "playwright-core";

/**
 * Launches Chrome with the guard proxy as its only way out. Playwright's own
 * signal handlers are off: the caller owns signals and cleanup.
 * `options`: { executablePath, env (the whole environment), proxy, args? }.
 */
export function launchGuardedBrowser(options) {
  return chromium.launch({
    executablePath: options.executablePath,
    env: options.env,
    handleSIGINT: false,
    handleSIGTERM: false,
    handleSIGHUP: false,
    args: [
      `--proxy-server=${options.proxy.origin}`,
      // Chrome bypasses a proxy for loopback by default; "<-loopback>" removes that rule.
      "--proxy-bypass-list=<-loopback>",
      // WebRTC must not open UDP around the proxy.
      "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-background-networking",
      "--disable-component-update",
      ...(options.args ?? []),
    ],
  });
}

/**
 * A context that may load only the proxy's target origin (plus data: and
 * blob:), without service workers. Returns { context, blocked }, where
 * `blocked` collects the origins it aborted.
 */
export async function guardedContext(browser, proxy, options) {
  const blocked = new Set();
  const context = await browser.newContext({
    viewport: options.viewport,
    deviceScaleFactor: options.deviceScaleFactor ?? 1,
    colorScheme: "light",
    locale: "en-US",
    timezoneId: "UTC",
    serviceWorkers: "block",
  });
  await context.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin === proxy.target || url.protocol === "data:" || url.protocol === "blob:") return route.continue();
    blocked.add(url.origin);
    return route.abort("blockedbyclient");
  });
  return { context, blocked };
}
