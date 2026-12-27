import { rm } from "node:fs/promises";

export const TERM_TIMEOUT_MS = 10_000;
export const FORCED_EXIT_TIMEOUT_MS = 5_000;
export const TRANSIENT_DELETE_CODES = Object.freeze(["EPERM", "EBUSY", "ENOTEMPTY"]);
// Windows can retain Chromium's first-party-sets SQLite handle beyond the parent
// exit. Keep retrying only owned temporary paths and known transient errors; a
// persistent lock still fails the gate after this bounded 25.55-second window.
export const DELETE_RETRY_DELAYS_MS = Object.freeze([50, 100, 200, 400, 800, 1600, 3200, 6400, 12800]);

const transientDeleteCodes = new Set(TRANSIENT_DELETE_CODES);
const sleep = (milliseconds) => new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));

export function hasProcessExited(child, probe = process.kill) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return true;
  if (!Number.isInteger(child.pid) || child.pid <= 0) return false;
  // Windows may reap a spawned browser before Node emits its exit/close event.
  // Only ESRCH proves this exact owned PID is absent; permission errors do not.
  try { probe(child.pid, 0); return false; }
  catch (error) { return error?.code === "ESRCH"; }
}

export function waitForProcessTermination(child, timeoutMs, { probe, pollIntervalMs = 100 } = {}) {
  const exited = () => hasProcessExited(child, probe);
  if (exited()) return Promise.resolve(true);

  return new Promise((resolvePromise) => {
    let settled = false;
    const finish = (didExit) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(poll);
      child.off("exit", onExit);
      child.off("close", onClose);
      resolvePromise(didExit);
    };
    const onExit = () => finish(true);
    const onClose = () => finish(true);
    const timer = setTimeout(() => finish(exited()), timeoutMs);
    const poll = setInterval(() => { if (exited()) finish(true); }, pollIntervalMs);
    child.once("exit", onExit);
    child.once("close", onClose);
    if (exited()) finish(true);
  });
}

export async function terminateProcess(child, label, options = {}) {
  if (hasProcessExited(child, options.probe)) return { label, status: "already-exited" };

  const waitForTermination = options.waitForTermination ?? ((process, timeout) => waitForProcessTermination(process, timeout, { probe: options.probe }));
  const termTimeoutMs = options.termTimeoutMs ?? TERM_TIMEOUT_MS;
  const forcedExitTimeoutMs = options.forcedExitTimeoutMs ?? FORCED_EXIT_TIMEOUT_MS;

  const gracefulTimeoutMs = options.gracefulTimeoutMs ?? 0;
  if (gracefulTimeoutMs > 0 && await waitForTermination(child, gracefulTimeoutMs)) return { label, status: "graceful" };

  child.kill("SIGTERM");
  if (await waitForTermination(child, termTimeoutMs)) return { label, status: "terminated" };

  child.kill("SIGKILL");
  if (await waitForTermination(child, forcedExitTimeoutMs)) return { label, status: "forced" };

  throw new Error(`${label} did not exit within ${termTimeoutMs} ms after SIGTERM or ${forcedExitTimeoutMs} ms after SIGKILL.`);
}

export async function terminateSpawnedProcesses(processes, options = {}) {
  const results = await Promise.allSettled(
    processes.map(({ process: child, label }) => terminateProcess(child, label, options))
  );
  const failures = results.filter((result) => result.status === "rejected").map((result) => result.reason);
  if (failures.length) throw new AggregateError(failures, `Failed to terminate ${failures.length} spawned process(es).`);
  return results.map((result) => result.value);
}

export async function removeTemporaryPath(path, options = {}, dependencies = {}) {
  if (!path) return { attempts: 0, retryDurationMs: 0 };

  const remove = dependencies.remove ?? rm;
  const wait = dependencies.sleep ?? sleep;
  const retryDelays = dependencies.retryDelays ?? DELETE_RETRY_DELAYS_MS;
  let retryDurationMs = 0;

  for (let attempt = 0; ; attempt += 1) {
    try {
      await remove(path, options);
      return { attempts: attempt + 1, retryDurationMs };
    } catch (error) {
      if (!transientDeleteCodes.has(error?.code) || attempt >= retryDelays.length) throw error;
      const delay = retryDelays[attempt];
      retryDurationMs += delay;
      await wait(delay);
    }
  }
}

export async function cleanupBrowserHarness({ client, processes = [], temporaryPaths = [] }, dependencies = {}) {
  const failures = [];

  // Gracefully close the browser tree before releasing its DevTools connection.
  // A closed transport may reject this request; verified process termination is still required.
  if (typeof client?.send === "function") {
    try { await client.send("Browser.close", {}, 5000); } catch { /* Signal fallback below remains fail-closed. */ }
  }
  try {
    await client?.close();
  } catch (error) {
    failures.push(error);
  }

  try {
    const terminate = dependencies.terminateSpawnedProcesses ?? terminateSpawnedProcesses;
    // Let Browser.close finish flushing its profile before considering a signal.
    await terminate(processes, { gracefulTimeoutMs: typeof client?.send === "function" ? 2000 : 0, ...dependencies.processOptions });
  } catch (error) {
    failures.push(error);
  }

  if (failures.length) throw new AggregateError(failures, "Browser harness process cleanup failed.");

  const removalResults = [];
  for (const entry of temporaryPaths) {
    try {
      const remove = dependencies.removeTemporaryPath ?? removeTemporaryPath;
      removalResults.push(await remove(entry.path, entry.options));
    } catch (error) {
      failures.push(error);
    }
  }

  if (failures.length) throw new AggregateError(failures, "Browser harness temporary-path cleanup failed.");
  return { status: "passed", removalResults };
}

export function finalizeHarnessOutcome({ report, workflowError, cleanupError, passStatus = "passed", failStatus = "failed" }) {
  if (workflowError) {
    return {
      report: {
        ...report,
        status: failStatus,
        error: String(workflowError?.message ?? workflowError),
        cleanup: cleanupError
          ? { status: failStatus, error: String(cleanupError?.message ?? cleanupError) }
          : { status: passStatus }
      },
      failure: workflowError
    };
  }

  if (cleanupError) {
    return {
      report: {
        ...report,
        status: failStatus,
        phase: "cleanup",
        error: String(cleanupError?.message ?? cleanupError),
        cleanup: { status: failStatus, error: String(cleanupError?.message ?? cleanupError) }
      },
      failure: cleanupError
    };
  }

  return {
    report: { ...report, status: passStatus, cleanup: { status: passStatus } },
    failure: null
  };
}
