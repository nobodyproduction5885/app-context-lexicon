export const MAX_IMPORT_FILE_BYTES = 8_000_000;
export const MAX_PACK_FILE_BYTES = 50_000_000;

export function downloadText(filename, content, type = "text/plain;charset=utf-8") {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export function downloadJson(filename, value) {
  downloadText(filename, `${JSON.stringify(value, null, 2)}\n`, "application/json;charset=utf-8");
}

export async function readFileAsText(file, options = {}) {
  if (!file) throw new Error("No file was selected.");
  const maximumBytes = Number(options.maximumBytes ?? MAX_IMPORT_FILE_BYTES);
  if (!Number.isFinite(maximumBytes) || maximumBytes <= 0) throw new Error("The configured file-size limit is invalid.");
  const size = Number(file.size ?? 0);
  if (Number.isFinite(size) && size > maximumBytes) {
    const label = options.label ?? "Selected file";
    throw new Error(`${label} is ${formatBytes(size)}; the current limit is ${formatBytes(maximumBytes)}.`);
  }
  if (typeof file.text !== "function") throw new Error("The selected file cannot be read as text.");
  const text = await file.text();
  if (new TextEncoder().encode(text).byteLength > maximumBytes) {
    throw new Error(`${options.label ?? "Selected file"} exceeds the ${formatBytes(maximumBytes)} decoded-text limit.`);
  }
  return text;
}

export function copyText(text) {
  if (navigator.clipboard?.writeText) return navigator.clipboard.writeText(text);
  const textarea = document.createElement("textarea");
  textarea.value = text;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.append(textarea);
  textarea.select();
  document.execCommand("copy");
  textarea.remove();
  return Promise.resolve();
}

function formatBytes(value) {
  const bytes = Math.max(0, Number(value) || 0);
  if (bytes < 1_000) return `${bytes} B`;
  if (bytes < 1_000_000) return `${(bytes / 1_000).toFixed(1)} KB`;
  return `${(bytes / 1_000_000).toFixed(1)} MB`;
}
