import { escapeHtml } from "./components.js";
import { icon } from "./icons.js";

function region() {
  let element = document.querySelector(".toast-region");
  if (!element) {
    element = document.createElement("div");
    element.className = "toast-region";
    element.setAttribute("aria-live", "polite");
    document.body.append(element);
  }
  return element;
}

export function showToast(title, message = "", tone = "default", timeout = 3600) {
  const toast = document.createElement("div");
  toast.className = `toast ${tone === "default" ? "" : tone}`;
  toast.innerHTML = `${icon(tone === "error" ? "alert" : "check")}<div><strong>${escapeHtml(title)}</strong>${message ? `<span>${escapeHtml(message)}</span>` : ""}</div>`;
  region().append(toast);
  const dismiss = () => toast.remove();
  toast.addEventListener("click", dismiss);
  setTimeout(dismiss, timeout);
}
