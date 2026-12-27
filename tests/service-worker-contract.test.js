import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { observeRegistrationLifecycle } from "../app/src/offline/registerServiceWorker.js";

const source = await readFile(new URL("../app/sw.js", import.meta.url), "utf8");

test("service worker uses a build revision and complete install lifecycle", () => {
  assert.match(source, /__CONTEXT_LEXICON_BUILD_REVISION__/);
  assert.match(source, /event\.waitUntil\(installApplicationShell\(\)\)/);
  assert.match(source, /await cache\.addAll\(requests\)/);
  assert.match(source, /await caches\.delete\(CACHE_NAME\)/);
});

test("service worker limits HTML fallback to classified navigations", () => {
  assert.match(source, /classification === "navigation"/);
  assert.match(source, /NAVIGATION_FALLBACK_URL/);
  assert.match(source, /status: 504/);
  assert.doesNotMatch(source, /cached\s*\?\?\s*caches\.match\([^)]*index\.html/);
});

test("runtime cache writes are lifecycle-attached and response-filtered", () => {
  assert.match(source, /policy\.responseCanBeCached\(response\)/);
  assert.match(source, /event\.waitUntil\(cache\.put\(event\.request, response\.clone\(\)\)\)/);
  assert.match(source, /key\.startsWith\(policy\.CACHE_PREFIX\)/);
});

class FakeWorker extends EventTarget {
  constructor(state) {
    super();
    this.state = state;
    this.scriptURL = "https://example.test/sw.js";
    this.listeners = 0;
  }

  addEventListener(type, listener, options) {
    this.listeners += 1;
    return super.addEventListener(type, listener, options);
  }

  removeEventListener(type, listener, options) {
    this.listeners -= 1;
    return super.removeEventListener(type, listener, options);
  }

  transition(state) {
    this.state = state;
    this.dispatchEvent(new Event("statechange"));
  }
}

class FakeRegistration extends EventTarget {
  constructor({ installing = null, waiting = null, active = null } = {}) {
    super();
    this.installing = installing;
    this.waiting = waiting;
    this.active = active;
    this.listeners = 0;
  }

  addEventListener(type, listener, options) {
    this.listeners += 1;
    return super.addEventListener(type, listener, options);
  }

  removeEventListener(type, listener, options) {
    this.listeners -= 1;
    return super.removeEventListener(type, listener, options);
  }
}

function assertListenersRemoved(registration, ...workers) {
  assert.equal(registration.listeners, 0);
  for (const worker of workers) assert.equal(worker.listeners, 0);
}

test("bounded lifecycle observation resolves an active worker without navigator.ready", async () => {
  const active = new FakeWorker("activated");
  const registration = new FakeRegistration({ active });
  const result = await observeRegistrationLifecycle(registration, { timeoutMs: 50 });
  assert.equal(result.worker, active);
  assert.equal(result.outcome, "active");
  assert.equal(result.updateFailed, false);
  assertListenersRemoved(registration, active);
});

test("clean installation activates and removes lifecycle listeners", async () => {
  const worker = new FakeWorker("installing");
  const registration = new FakeRegistration({ installing: worker });
  const resultPromise = observeRegistrationLifecycle(registration, { timeoutMs: 100 });
  worker.transition("activated");
  const result = await resultPromise;
  assert.equal(result.worker, worker);
  assert.equal(result.outcome, "active");
  assertListenersRemoved(registration, worker);
});

test("clean-install redundancy rejects and removes lifecycle listeners", async () => {
  const firstInstall = new FakeWorker("installing");
  const registration = new FakeRegistration({ installing: firstInstall });
  const failed = observeRegistrationLifecycle(registration, { timeoutMs: 100 });
  firstInstall.transition("redundant");
  await assert.rejects(failed, (error) => error.name === "ServiceWorkerInstallError");
  assertListenersRemoved(registration, firstInstall);
});

test("an installed replacement settles promptly as update available", async () => {
  const incumbent = new FakeWorker("activated");
  const update = new FakeWorker("installing");
  const registration = new FakeRegistration({ installing: update, active: incumbent });
  const availablePromise = observeRegistrationLifecycle(registration, { timeoutMs: 100 });
  update.transition("installed");
  const available = await availablePromise;
  assert.equal(available.worker, update);
  assert.equal(available.outcome, "update-available");
  assert.equal(available.updateFailed, false);
  assertListenersRemoved(registration, update);
});

test("a redundant replacement retains its incumbent and reports update failure", async () => {
  const incumbent = new FakeWorker("activated");
  const update = new FakeWorker("installing");
  const registration = new FakeRegistration({ installing: update, active: incumbent });
  const retainedPromise = observeRegistrationLifecycle(registration, { timeoutMs: 100 });
  update.transition("redundant");
  const retained = await retainedPromise;
  assert.equal(retained.worker, incumbent);
  assert.equal(retained.outcome, "update-failed-incumbent-retained");
  assert.equal(retained.updateFailed, true);
  assertListenersRemoved(registration, update);
});

test("lifecycle observation fails within a bounded timeout", async () => {
  const registration = new FakeRegistration();
  await assert.rejects(
    observeRegistrationLifecycle(registration, { timeoutMs: 5 }),
    (error) => error.name === "ServiceWorkerLifecycleTimeout"
  );
  assertListenersRemoved(registration);
});

test("updatefound workers are observed and all listeners are removed after settlement", async () => {
  const incumbent = new FakeWorker("activated");
  const update = new FakeWorker("installing");
  const registration = new FakeRegistration();
  const resultPromise = observeRegistrationLifecycle(registration, { timeoutMs: 100 });
  registration.active = incumbent;
  registration.installing = update;
  registration.dispatchEvent(new Event("updatefound"));
  update.transition("installed");
  const result = await resultPromise;
  assert.equal(result.outcome, "update-available");
  assertListenersRemoved(registration, update);
});
