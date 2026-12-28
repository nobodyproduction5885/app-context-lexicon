import test from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import {
  cleanupBrowserHarness,
  DELETE_RETRY_DELAYS_MS,
  finalizeHarnessOutcome,
  hasProcessExited,
  removeTemporaryPath,
  terminateProcess,
  waitForProcessTermination
} from "../scripts/browser-process-cleanup.mjs";

class FakeChild extends EventEmitter {
  constructor(onKill = () => {}) {
    super();
    this.exitCode = null;
    this.signalCode = null;
    this.killed = false;
    this.signals = [];
    this.onKill = onKill;
  }

  kill(signal) {
    this.killed = true;
    this.signals.push(signal);
    this.onKill(signal, this);
    return true;
  }
}

test("already-exited and undefined processes need no signal", async () => {
  const child = new FakeChild();
  child.exitCode = 0;
  assert.equal(hasProcessExited(undefined), true);
  assert.deepEqual(await terminateProcess(child, "exited"), { label: "exited", status: "already-exited" });
  assert.deepEqual(child.signals, []);
});

test("normal termination awaits exit after SIGTERM", async () => {
  const child = new FakeChild((signal, process) => {
    if (signal === "SIGTERM") queueMicrotask(() => {
      process.signalCode = signal;
      process.emit("exit", null, signal);
    });
  });
  assert.deepEqual(await terminateProcess(child, "normal"), { label: "normal", status: "terminated" });
  assert.deepEqual(child.signals, ["SIGTERM"]);
});

test("termination forces a process only after the TERM timeout", async () => {
  const child = new FakeChild();
  const waits = [false, true];
  const result = await terminateProcess(child, "forced", { waitForTermination: async () => waits.shift() });
  assert.deepEqual(result, { label: "forced", status: "forced" });
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
});

test("termination fails explicitly after the forced-exit timeout", async () => {
  const child = new FakeChild();
  await assert.rejects(
    terminateProcess(child, "stuck", { waitForTermination: async () => false, termTimeoutMs: 3, forcedExitTimeoutMs: 4 }),
    /did not exit within 3 ms after SIGTERM or 4 ms after SIGKILL/
  );
  assert.deepEqual(child.signals, ["SIGTERM", "SIGKILL"]);
});

test("killed is not treated as exit proof", () => {
  const child = new FakeChild();
  child.killed = true;
  assert.equal(hasProcessExited(child), false);
});

test("temporary-path removal retries all transient Windows codes then succeeds", async () => {
  const codes = ["EPERM", "EBUSY", "ENOTEMPTY"];
  const delays = [];
  let calls = 0;
  const result = await removeTemporaryPath("owned", {}, {
    remove: async () => {
      const code = codes[calls++];
      if (code) throw Object.assign(new Error(code), { code });
    },
    sleep: async (delay) => delays.push(delay)
  });
  assert.equal(calls, 4);
  assert.deepEqual(delays, DELETE_RETRY_DELAYS_MS.slice(0, 3));
  assert.deepEqual(result, { attempts: 4, retryDurationMs: 350 });
});

test("non-transient deletion failure is immediate", async () => {
  let calls = 0;
  await assert.rejects(removeTemporaryPath("owned", {}, {
    remove: async () => {
      calls += 1;
      throw Object.assign(new Error("denied"), { code: "EACCES" });
    },
    sleep: async () => assert.fail("non-transient errors must not sleep")
  }), /denied/);
  assert.equal(calls, 1);
});

test("a delayed Windows profile handle can release after the first six seconds without weakening exhaustion", async () => {
  let elapsed = 0, attempts = 0;
  const result = await removeTemporaryPath("owned-profile", {}, {
    remove: async () => { attempts++; if (elapsed < 10000) throw Object.assign(new Error("SQLite handle still closing"), { code: "EBUSY" }); },
    sleep: async delay => { elapsed += delay; }
  });
  assert.ok(attempts > 8);
  assert.ok(result.retryDurationMs >= 10000 && result.retryDurationMs <= 25550);
});

test("transient deletion exhaustion is bounded", async () => {
  let calls = 0;
  const delays = [];
  await assert.rejects(removeTemporaryPath("owned", {}, {
    remove: async () => {
      calls += 1;
      throw Object.assign(new Error("busy"), { code: "EBUSY" });
    },
    sleep: async (delay) => delays.push(delay)
  }), /busy/);
  assert.equal(calls, DELETE_RETRY_DELAYS_MS.length + 1);
  assert.deepEqual(delays, DELETE_RETRY_DELAYS_MS);
});

test("owned paths are not deleted before process exit confirmation", async () => {
  let releaseTermination;
  const termination = new Promise((resolvePromise) => { releaseTermination = resolvePromise; });
  let removed = false;
  const cleanup = cleanupBrowserHarness({
    client: { close: async () => {} },
    processes: [{ process: new FakeChild(), label: "child" }],
    temporaryPaths: [{ path: "owned", options: { recursive: true, force: true } }]
  }, {
    terminateSpawnedProcesses: async () => termination,
    removeTemporaryPath: async () => { removed = true; }
  });
  await new Promise((resolvePromise) => setImmediate(resolvePromise));
  assert.equal(removed, false);
  releaseTermination();
  await cleanup;
  assert.equal(removed, true);
});

test("primary workflow error is preserved when cleanup also fails", () => {
  const workflowError = new Error("workflow failed");
  const cleanupError = new Error("cleanup failed");
  const outcome = finalizeHarnessOutcome({ report: { checkedAt: "now" }, workflowError, cleanupError });
  assert.equal(outcome.failure, workflowError);
  assert.equal(outcome.report.status, "failed");
  assert.equal(outcome.report.error, "workflow failed");
  assert.deepEqual(outcome.report.cleanup, { status: "failed", error: "cleanup failed" });
});

test("passing assertions with failed cleanup produce a cleanup-phase failure", () => {
  const cleanupError = new Error("cleanup failed");
  const outcome = finalizeHarnessOutcome({ report: {}, cleanupError });
  assert.equal(outcome.failure, cleanupError);
  assert.equal(outcome.report.status, "failed");
  assert.equal(outcome.report.phase, "cleanup");
});

test("passing assertions and cleanup produce a passing report", () => {
  const outcome = finalizeHarnessOutcome({ report: { evidence: true } });
  assert.equal(outcome.failure, null);
  assert.deepEqual(outcome.report, { evidence: true, status: "passed", cleanup: { status: "passed" } });
});

test("all six browser harnesses use the shared cleanup contract", async () => {
  const files = [
    "browser-smoke.mjs",
    "browser-import-safety.mjs",
    "import-performance-smoke.mjs",
    "accessibility-smoke.mjs",
    "responsive-containment-smoke.mjs",
    "service-worker-lifecycle-smoke.mjs"
  ];
  for (const file of files) {
    const source = await readFile(new URL(`../scripts/${file}`, import.meta.url), "utf8");
    if (file === "browser-smoke.mjs") {
      assert.match(source, /from "\.\/dictionary-browser-harness\.mjs"/);
      assert.match(source, /await runBrowserHarness\("browser-smoke"/);
      const harness = await readFile(new URL("../scripts/dictionary-browser-harness.mjs", import.meta.url), "utf8");
      assert.match(harness, /from "\.\/browser-process-cleanup\.mjs"/);
      assert.match(harness, /await cleanupBrowserHarness\(/);
      assert.match(harness, /finalizeHarnessOutcome\(/);
    } else {
      assert.match(source, /from "\.\/browser-process-cleanup\.mjs"/);
    }
    assert.doesNotMatch(source, /\.killed/);
  }
});

test("Intent Composer production harness inherits verified browser/server/profile cleanup", async () => {
  const intent = await readFile(new URL("../scripts/intent-workflow.mjs", import.meta.url), "utf8");
  const shared = await readFile(new URL("../scripts/dictionary-browser-harness.mjs", import.meta.url), "utf8");
  assert.match(intent, /runBrowserHarness\("intent-workflow"/);
  assert.match(intent, /from "\.\/dictionary-browser-harness\.mjs"/);
  assert.match(shared, /from "\.\/browser-process-cleanup\.mjs"/);
  assert.match(shared, /cleanupBrowserHarness\(/);
  assert.match(shared, /finalizeHarnessOutcome\(/);
  assert.doesNotMatch(intent, /\.killed/);
});

test("only an absent owned PID proves exit when Node has not emitted termination", async () => {
  const child = new FakeChild(); child.pid = 731;
  const absent = (pid, signal) => { assert.equal(pid, 731); assert.equal(signal, 0); throw Object.assign(new Error("absent"), { code: "ESRCH" }); };
  assert.equal(hasProcessExited(child, absent), true);
  assert.equal(hasProcessExited(child, () => true), false);
  assert.equal(hasProcessExited(child, () => { throw Object.assign(new Error("denied"), { code: "EPERM" }); }), false);
  assert.deepEqual(await terminateProcess(child, "reaped", { probe: absent }), { label: "reaped", status: "already-exited" });
  assert.deepEqual(child.signals, []);
});

test("OS exit polling settles without a child event and removes termination listeners", async () => {
  const child = new FakeChild(); child.pid = 732; let probes = 0;
  const probe = () => { if (++probes >= 4) throw Object.assign(new Error("absent"), { code: "ESRCH" }); };
  assert.equal(await waitForProcessTermination(child, 100, { probe, pollIntervalMs: 1 }), true);
  assert.equal(child.exitCode, null);
  assert.equal(child.listenerCount("exit"), 0);
  assert.equal(child.listenerCount("close"), 0);
});

test("browser close precedes transport release and failed graceful close still requires exit proof", async () => {
  const calls = [];
  await assert.rejects(cleanupBrowserHarness({
    client: { send: async (method, params, timeout) => { calls.push(method); assert.deepEqual(params, {}); assert.equal(timeout, 5000); throw new Error("closed transport"); }, close: async () => calls.push("transport") },
    processes: [{ process: new FakeChild(), label: "owned" }], temporaryPaths: [{ path: "owned" }]
  }, {
    terminateSpawnedProcesses: async () => { calls.push("termination"); throw new Error("not exited"); },
    removeTemporaryPath: async () => assert.fail("Never remove an owned path before process exit proof")
  }), /process cleanup failed/);
  assert.deepEqual(calls, ["Browser.close", "transport", "termination"]);
});

test("requested graceful shutdown is observed before any process signal", async () => {
  const child = new FakeChild(() => assert.fail("A gracefully exiting process must not be killed"));
  const waits = [];
  assert.deepEqual(await terminateProcess(child, "closing", {
    gracefulTimeoutMs: 2000, waitForTermination: async (_child, timeout) => { waits.push(timeout); return true; }
  }), { label: "closing", status: "graceful" });
  assert.deepEqual(waits, [2000]);
  assert.deepEqual(child.signals, []);
});

test("a bounded graceful timeout still falls back to verified signal termination", async () => {
  const child = new FakeChild(); const waits = [];
  assert.deepEqual(await terminateProcess(child, "fallback", {
    gracefulTimeoutMs: 2000, termTimeoutMs: 3000,
    waitForTermination: async (_child, timeout) => { waits.push(timeout); return waits.length > 1; }
  }), { label: "fallback", status: "terminated" });
  assert.deepEqual(waits, [2000, 3000]);
  assert.deepEqual(child.signals, ["SIGTERM"]);
});
