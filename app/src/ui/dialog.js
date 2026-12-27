import { escapeHtml } from "./components.js";
import { icon } from "./icons.js";

let dialogSequence = 0;
const modalStack = [];
const isolatedElements = new Map();

function focusableElements(root) {
  return [...root.querySelectorAll([
    "a[href]",
    "button:not([disabled])",
    "input:not([disabled]):not([type='hidden'])",
    "select:not([disabled])",
    "textarea:not([disabled])",
    "[tabindex]:not([tabindex='-1'])"
  ].join(","))].filter((element) => !element.hidden && element.getAttribute("aria-hidden") !== "true");
}

function isolateBackground() {
  const activeBackdrop = modalStack.at(-1)?.backdrop ?? null;
  for (const element of [...document.body.children]) {
    if (element === activeBackdrop) {
      element.inert = false;
      element.removeAttribute("aria-hidden");
      continue;
    }
    if (!isolatedElements.has(element)) {
      isolatedElements.set(element, {
        inert: Boolean(element.inert),
        ariaHidden: element.getAttribute("aria-hidden")
      });
    }
    element.inert = true;
    element.setAttribute("aria-hidden", "true");
  }
}

function restoreBackground() {
  if (modalStack.length) {
    isolateBackground();
    return;
  }
  for (const [element, previous] of isolatedElements) {
    element.inert = previous.inert;
    if (previous.ariaHidden === null) element.removeAttribute("aria-hidden");
    else element.setAttribute("aria-hidden", previous.ariaHidden);
  }
  isolatedElements.clear();
}

function focusInitialControl(form, initialFocus) {
  const target = initialFocus ? form.querySelector(initialFocus) : null;
  (target ?? focusableElements(form)[0] ?? form).focus();
}

export function openFormDialog({ title, description = "", body = "", submitLabel = "Save", danger = false, initialFocus = null }) {
  return new Promise((resolve) => {
    const sequence = ++dialogSequence;
    const titleId = `dialog-title-${sequence}`;
    const descriptionId = `dialog-description-${sequence}`;
    const backdrop = document.createElement("div");
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    backdrop.className = "modal-backdrop";
    backdrop.innerHTML = `<form class="modal" role="dialog" aria-modal="true" aria-labelledby="${titleId}" ${description ? `aria-describedby="${descriptionId}"` : ""} tabindex="-1">
      <div class="modal-header"><div><h2 id="${titleId}">${escapeHtml(title)}</h2>${description ? `<p id="${descriptionId}">${escapeHtml(description)}</p>` : ""}</div><button type="button" class="btn btn-ghost btn-icon" data-modal-close aria-label="Close ${escapeHtml(title)}">${icon("x")}</button></div>
      <div class="modal-body">${body}</div>
      <div class="modal-footer"><button type="button" class="btn" data-modal-close>Cancel</button><button type="submit" class="btn ${danger ? "btn-danger" : "btn-primary"}">${escapeHtml(submitLabel)}</button></div>
    </form>`;
    document.body.append(backdrop);
    const form = backdrop.querySelector("form");
    const stackEntry = { backdrop, form, previouslyFocused };
    modalStack.push(stackEntry);
    isolateBackground();

    let settled = false;
    const close = (value) => {
      if (settled) return;
      settled = true;
      const index = modalStack.indexOf(stackEntry);
      if (index >= 0) modalStack.splice(index, 1);
      backdrop.remove();
      restoreBackground();
      queueMicrotask(() => {
        if (previouslyFocused?.isConnected && !previouslyFocused.closest("[inert]")) previouslyFocused.focus();
        else modalStack.at(-1)?.form?.focus();
      });
      resolve(value);
    };

    backdrop.addEventListener("click", (event) => {
      if (event.target === backdrop || event.target.closest("[data-modal-close]")) close(null);
    });
    backdrop.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close(null);
        return;
      }
      if (event.key !== "Tab") return;
      const controls = focusableElements(form);
      if (!controls.length) {
        event.preventDefault();
        form.focus();
        return;
      }
      const first = controls[0];
      const last = controls.at(-1);
      if (event.shiftKey && (document.activeElement === first || document.activeElement === form)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
    form.addEventListener("invalid", (event) => {
      event.preventDefault();
      event.target.focus();
    }, true);
    form.addEventListener("submit", (event) => {
      event.preventDefault();
      if (!form.checkValidity()) {
        form.reportValidity();
        form.querySelector(":invalid")?.focus();
        return;
      }
      close(new FormData(form));
    });
    focusInitialControl(form, initialFocus);
  });
}

export async function confirmDialog({ title, description, confirmLabel = "Confirm", danger = false }) {
  const result = await openFormDialog({
    title,
    description,
    body: `<div class="callout ${danger ? "danger" : "warning"}"><strong>This action requires confirmation.</strong><p>${escapeHtml(description)}</p></div>`,
    submitLabel: confirmLabel,
    danger
  });
  return Boolean(result);
}
