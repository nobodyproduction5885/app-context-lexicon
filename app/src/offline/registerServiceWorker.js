function diagnosticsRegion() {
  globalThis.contextLexiconDiagnostics ??= {};
  globalThis.contextLexiconDiagnostics.serviceWorker ??= { status: "not-started" };
  return globalThis.contextLexiconDiagnostics.serviceWorker;
}

function setStatus(status, details = {}) {
  const region = diagnosticsRegion();
  Object.assign(region, { status, updatedAt: new Date().toISOString(), ...details });
  return region;
}

function developmentLog(message, detail = null) {
  if (!["127.0.0.1", "localhost"].includes(location.hostname)) return;
  console.info(`[Context Lexicon offline] ${message}`, detail ?? "");
}

function sanitizedWorkerScriptUrl(worker) {
  if (!worker?.scriptURL) return null;
  try {
    const url = new URL(worker.scriptURL, location.href);
    if (url.origin !== location.origin) return null;
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return null;
  }
}

async function readBuildDescriptor() {
  const response = await fetch("./version.json", {
    cache: "no-store",
    credentials: "same-origin",
    headers: { accept: "application/json" }
  });
  if (!response.ok) throw new Error(`version.json returned ${response.status}`);
  const value = await response.json();
  if (value?.runtime !== "dependency-free-web" || typeof value.revision !== "string" || !value.revision.trim()) {
    throw new Error("version.json is not a supported production build descriptor");
  }
  return value;
}

function watchForUpdates(registration) {
  registration.addEventListener("updatefound", () => {
    const worker = registration.installing;
    if (!worker) return;
    const hasIncumbent = Boolean(registration.active || navigator.serviceWorker.controller);
    setStatus(hasIncumbent ? "installing-update" : "installing", { scriptURL: sanitizedWorkerScriptUrl(worker) });
    worker.addEventListener("statechange", () => {
      if (worker.state === "installed" && hasIncumbent) {
        setStatus("update-available", { scriptURL: sanitizedWorkerScriptUrl(worker) });
      }
      if (worker.state === "redundant") {
        setStatus(hasIncumbent ? "update-failed" : "failed", {
          scriptURL: sanitizedWorkerScriptUrl(worker),
          reason: hasIncumbent ? "update-install-redundant" : "initial-install-redundant"
        });
        developmentLog(hasIncumbent
          ? "A service-worker update became redundant before activation."
          : "The initial service-worker installation became redundant.");
      }
    });
  });
}

function activateWaitingWorker(registration) {
  if (!registration.waiting) return false;
  let reloadRequested = true;
  const reload = () => {
    if (!reloadRequested) return;
    reloadRequested = false;
    location.reload();
  };
  navigator.serviceWorker.addEventListener("controllerchange", reload, { once: true });
  setStatus("activating-update", { scriptURL: sanitizedWorkerScriptUrl(registration.waiting) });
  registration.waiting.postMessage({ type: "ACTIVATE_UPDATE" });
  return true;
}

export function observeRegistrationLifecycle(registration, { timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    const listeners = [];
    let settled = false;
    let observedWorker = null;
    let timer = null;
    const incumbent = registration.active ?? null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      for (const [target, type, listener] of listeners) target.removeEventListener(type, listener);
    };
    const finish = (result, error = null) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(result);
    };
    const lifecycleError = (reason) => {
      const error = new Error(`Service-worker lifecycle ${reason}.`);
      error.name = reason === "timed out" ? "ServiceWorkerLifecycleTimeout" : "ServiceWorkerInstallError";
      return error;
    };
    const inspect = () => {
      const candidate = registration.installing ?? registration.waiting ?? observedWorker;
      if (candidate) {
        if (candidate.state === "activated") {
          finish({ registration, worker: registration.active ?? candidate, outcome: "active", updateFailed: false });
        } else if (candidate.state === "installed" && (incumbent || registration.active)) {
          finish({ registration, worker: candidate, outcome: "update-available", updateFailed: false });
        } else if (candidate.state === "redundant") {
          if (incumbent?.state === "activated" || registration.active?.state === "activated") {
            finish({ registration, worker: registration.active ?? incumbent, outcome: "update-failed-incumbent-retained", updateFailed: true });
          } else {
            finish(null, lifecycleError("failed"));
          }
        }
        return;
      }
      const active = registration.active;
      if (active?.state === "activated") {
        finish({ registration, worker: active, outcome: "active", updateFailed: false });
      }
    };
    const observeWorker = (worker) => {
      if (!worker || worker === observedWorker) return;
      observedWorker = worker;
      const stateListener = () => inspect();
      worker.addEventListener("statechange", stateListener);
      listeners.push([worker, "statechange", stateListener]);
      inspect();
    };
    const updateListener = () => {
      observeWorker(registration.installing ?? registration.waiting);
      inspect();
    };
    registration.addEventListener("updatefound", updateListener);
    listeners.push([registration, "updatefound", updateListener]);
    timer = setTimeout(() => finish(null, lifecycleError("timed out")), Math.max(1, timeoutMs));
    observeWorker(registration.installing ?? registration.waiting);
    inspect();
  });
}

export async function registerOfflineRuntime() {
  const region = diagnosticsRegion();
  if (!("serviceWorker" in navigator)) {
    setStatus("unsupported");
    return null;
  }
  if (!location.protocol.startsWith("http")) {
    setStatus("unsupported-protocol", { protocol: location.protocol });
    return null;
  }
  if (new URL(location.href).searchParams.get("sw") === "off") {
    setStatus("disabled-for-session");
    return null;
  }

  let build;
  try {
    build = await readBuildDescriptor();
  } catch (error) {
    const existing = await navigator.serviceWorker.getRegistration("./");
    if (existing || navigator.serviceWorker.controller) {
      setStatus("offline-existing", {
        controlled: Boolean(navigator.serviceWorker.controller),
        reason: "build-descriptor-unavailable"
      });
      developmentLog("The build descriptor was unavailable; retaining the existing offline worker.", error.message);
      return existing;
    }
    setStatus("development-disabled", { reason: "build-descriptor-unavailable" });
    developmentLog("Service-worker registration is disabled for the unbuilt development source.", error.message);
    return null;
  }

  try {
    setStatus("registering", { revision: build.revision, version: build.version });
    const registration = await navigator.serviceWorker.register("./sw.js", {
      scope: "./",
      updateViaCache: "none"
    });
    watchForUpdates(registration);
    if (activateWaitingWorker(registration)) return registration;
    const lifecycle = await observeRegistrationLifecycle(registration);
    const ready = lifecycle.registration;
    if (lifecycle.outcome === "update-available") {
      setStatus("update-available", {
        revision: build.revision,
        version: build.version,
        controlled: Boolean(navigator.serviceWorker.controller),
        scriptURL: sanitizedWorkerScriptUrl(lifecycle.worker ?? ready.waiting)
      });
      return ready;
    }
    if (lifecycle.outcome === "update-failed-incumbent-retained") {
      setStatus("update-failed", {
        revision: build.revision,
        version: build.version,
        controlled: Boolean(navigator.serviceWorker.controller),
        scriptURL: sanitizedWorkerScriptUrl(lifecycle.worker ?? ready.active),
        reason: "update-install-failed-incumbent-retained"
      });
      return ready;
    }
    setStatus("ready", {
      revision: build.revision,
      version: build.version,
      controlled: Boolean(navigator.serviceWorker.controller),
      scriptURL: sanitizedWorkerScriptUrl(lifecycle.worker ?? ready.active)
    });
    return ready;
  } catch (error) {
    setStatus("failed", {
      revision: build.revision,
      version: build.version,
      reason: String(error?.name ?? "registration-error")
    });
    developmentLog("Service-worker registration failed.", error.message);
    return null;
  }
}

export function serviceWorkerDiagnostics() {
  return { ...diagnosticsRegion() };
}
