// Child process for tests/repo-images.test.ts and tests/livecheck-env.test.ts, started with
// NODE_USE_ENV_PROXY=1 and HTTP_PROXY pointing at a listener:
//
//   control <port>  a global fetch() to 127.0.0.1:<port> (goes to the env proxy)
//   guard <port>    repo-images' own calls: preflight() and a request through
//                   the guard proxy (must reach <port> directly)
//   probe <port>    livecheck:bb's readiness probe, bbServesApp() (must reach
//                   <port> directly)
//
// Prints one JSON line with what happened.

import { Agent, request } from "node:http";

import { bbServesApp } from "../../tools/livecheck-env.mjs";
import { preflight, startGuardProxy } from "../../tools/repo-images/guard-proxy.mjs";

const [mode, rawPort] = process.argv.slice(2);
const port = Number(rawPort);
const result = {};

if (mode === "control") {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/control`, { signal: AbortSignal.timeout(5000) });
    result.control = response.status;
  } catch (error) {
    result.control = String(error);
  }
} else if (mode === "probe") {
  result.probe = await bbServesApp(`http://127.0.0.1:${port}`);
} else {
  result.preflight = await preflight(`http://127.0.0.1:${port}`);
  const proxy = await startGuardProxy(port);
  const agent = new Agent({ keepAlive: false });
  result.viaGuard = await new Promise((resolve, reject) => {
    const url = new URL(proxy.origin);
    const req = request({ host: url.hostname, port: url.port, path: "/via-guard", agent }, (answer) => {
      answer.resume();
      resolve(answer.statusCode);
    });
    req.on("error", reject);
    req.end();
  });
  agent.destroy();
  await proxy.close();
}
console.log(JSON.stringify(result));
