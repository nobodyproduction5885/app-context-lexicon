import { access } from "node:fs/promises";
import { constants } from "node:fs";
import { join } from "node:path";

export function candidateBrowsers(environment = process.env) {
  const localAppData = environment.LOCALAPPDATA ?? "";
  const programFiles = environment.ProgramFiles ?? "";
  const programFilesX86 = environment["ProgramFiles(x86)"] ?? "";
  return [...new Set([
    environment.CHROMIUM_PATH,
    "/usr/bin/chromium",
    "/usr/bin/chromium-browser",
    "/usr/bin/google-chrome",
    "/usr/bin/google-chrome-stable",
    localAppData && join(localAppData, "Google", "Chrome", "Application", "chrome.exe"),
    localAppData && join(localAppData, "Microsoft", "Edge", "Application", "msedge.exe"),
    programFiles && join(programFiles, "Google", "Chrome", "Application", "chrome.exe"),
    programFiles && join(programFiles, "Microsoft", "Edge", "Application", "msedge.exe"),
    programFilesX86 && join(programFilesX86, "Microsoft", "Edge", "Application", "msedge.exe")
  ].filter(Boolean))];
}

export async function findBrowser(candidates = candidateBrowsers()) {
  for (const candidate of candidates) {
    try {
      await access(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Continue searching.
    }
  }
  return null;
}

export function missingBrowserResult(optional) {
  return {
    status: "skipped",
    exitCode: optional ? 0 : 1,
    reason: "Chromium, Chrome, or Edge was not found. Set CHROMIUM_PATH to a supported executable."
  };
}
