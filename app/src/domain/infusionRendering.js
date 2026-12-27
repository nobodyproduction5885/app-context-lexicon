// Shared byte-for-byte legacy rendering and local manifest replay. No storage reads.
export function renderOutput(items, format, profile) {
  if (!items.length) return "";
  const labels = items.map((item) => item.label);
  switch (format) {
    case "newline": return labels.map((label) => `- ${label}`).join("\n");
    case "prompt-block": {
      const instruction = profile.instruction ? `\nBehavioral guardrail: ${profile.instruction}` : "";
      return `Domain vocabulary: ${labels.join(", ")}${instruction}`;
    }
    case "relationship-aware": return items.map((item) => {
      const context = item.contextLabels?.length ? ` → ${item.contextLabels.slice(0, 3).join(", ")}` : "";
      return `${item.label}${context}`;
    }).join("; ");
    case "comma":
    default: return labels.join(", ");
  }
}
export const explanationAddition = (item, entry) => entry.text ? `\n${item.label} (${item.nodeId}) — ${entry.text}` : "";
export function replayPersonalizedManifest(manifest) {
  let output = renderOutput(manifest.selectedTerms, manifest.request.outputFormat, manifest.profile);
  output += manifest.personalization.guardrail;
  const selected = new Map(manifest.selectedTerms.map(item => [item.nodeId, item]));
  for (const entry of manifest.personalization.entries) if (entry.disposition === "added") output += explanationAddition(selected.get(entry.nodeId), entry);
  return output;
}
