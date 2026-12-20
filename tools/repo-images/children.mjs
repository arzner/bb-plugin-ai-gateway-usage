/**
 * Helper processes of tools/repo-images.mjs (the bb CLI), each in its own
 * process group and owned until it ends, so a signal or a timeout leaves
 * nothing running.
 */
import { spawn } from "node:child_process";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

/** pid -> promise that resolves once that helper ended. */
const children = new Map();

function killGroup(pid, signal) {
  try {
    process.kill(-pid, signal);
  } catch {}
}

/**
 * Run a helper command in its own process group: `stopChildren()` kills it
 * (and whatever it started) on teardown, and a timeout kills the group.
 * Resolves to { code, stdout, stderr }.
 */
export function run(command, args, env, timeoutMs) {
  return new Promise((done) => {
    const child = spawn(command, args, { env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk) => (stderr += chunk));
    const timer = setTimeout(() => {
      if (child.pid !== undefined) killGroup(child.pid, "SIGKILL");
    }, timeoutMs);
    let finished;
    const ended = new Promise((resolve) => (finished = resolve));
    if (child.pid !== undefined) children.set(child.pid, ended);
    const end = (code) => {
      clearTimeout(timer);
      if (child.pid !== undefined) {
        children.delete(child.pid);
        // Whatever it started in its group goes with it.
        killGroup(child.pid, "SIGKILL");
      }
      finished();
      done({ code, stdout, stderr });
    };
    child.on("error", (error) => {
      stderr += String(error);
      end(127);
    });
    child.on("close", (code, signal) => end(code ?? (signal !== null ? 128 : 1)));
  });
}

/** Stop every helper still running (SIGTERM, then SIGKILL); resolves when all have ended. */
export async function stopChildren() {
  const running = [...children.entries()];
  for (const [pid] of running) killGroup(pid, "SIGTERM");
  const all = Promise.all(running.map(([, ended]) => ended));
  const grace = await Promise.race([all.then(() => true), sleep(3000).then(() => false)]);
  if (!grace) {
    for (const [pid] of running) killGroup(pid, "SIGKILL");
    await all;
  }
}

/** True when something accepts TCP connections on 127.0.0.1:<port>. No HTTP is sent. */
export function portInUse(port) {
  return new Promise((done) => {
    const socket = net.connect({ host: "127.0.0.1", port });
    const finish = (inUse) => {
      socket.destroy();
      done(inUse);
    };
    socket.setTimeout(1000, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}
