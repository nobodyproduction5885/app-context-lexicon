import { icon } from "./icons.js";

export function escapeHtml(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

export function formatNumber(value) {
  return new Intl.NumberFormat().format(Number(value ?? 0));
}

export function formatPercent(value, digits = 0) {
  return `${(Number(value ?? 0) * 100).toFixed(digits)}%`;
}

export function formatDate(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.valueOf()) ? "—" : new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" }).format(date);
}

export function kindLabel(kind) {
  return String(kind ?? "unknown").replaceAll("-", " ").replace(/\b\w/g, (letter) => letter.toUpperCase());
}

export function kindBadge(kind) {
  const tone = {
    domain: "violet",
    concept: "blue",
    standard: "amber",
    prefix: "green",
    suffix: "green",
    root: "green",
    acronym: "amber",
    phrase: "",
    lexeme: ""
  }[kind] ?? "";
  return `<span class="badge ${tone}">${escapeHtml(kindLabel(kind))}</span>`;
}

export function pageHeader(title, description, actions = "") {
  return `<header class="page-header">
    <div><h1>${escapeHtml(title)}</h1><p>${escapeHtml(description)}</p></div>
    ${actions ? `<div class="page-actions">${actions}</div>` : ""}
  </header>`;
}

export function button({ label, iconName = null, action = "", style = "", size = "", disabled = false, type = "button", title = "" }) {
  return `<button type="${type}" class="btn ${style ? `btn-${style}` : ""} ${size ? `btn-${size}` : ""}" ${action ? `data-action="${action}"` : ""} ${disabled ? "disabled" : ""} ${title ? `title="${escapeHtml(title)}"` : ""}>
    ${iconName ? icon(iconName) : ""}<span>${escapeHtml(label)}</span>
  </button>`;
}

export function emptyState(iconName, title, description, action = "") {
  return `<div class="empty-state">${icon(iconName)}<strong>${escapeHtml(title)}</strong><p>${escapeHtml(description)}</p>${action ? `<div class="mt-4">${action}</div>` : ""}</div>`;
}

export function scoreBar(value) {
  const percentage = Math.max(0, Math.min(100, Number(value ?? 0) * 100));
  return `<div class="score-bar" aria-label="${percentage.toFixed(0)} percent"><span style="width:${percentage}%"></span></div>`;
}

export function nodeOption(node) {
  return `<option value="${escapeHtml(node.id)}">${escapeHtml(node.canonicalLabel)} — ${escapeHtml(kindLabel(node.kind))}</option>`;
}

export function downloadFilename(prefix, extension = "json") {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  return `${prefix}-${stamp}.${extension}`;
}
