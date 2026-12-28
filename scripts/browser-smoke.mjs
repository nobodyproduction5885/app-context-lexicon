import { evaluate, runBrowserHarness, waitExpression } from "./dictionary-browser-harness.mjs";
import { findBrowser, missingBrowserResult } from "./browser-discovery.mjs";

if (!(await findBrowser())) {
  const result = missingBrowserResult(process.argv.includes("--optional-browser"));
  console.log(JSON.stringify(result));
  process.exitCode = result.exitCode;
} else {
  await runBrowserHarness("browser-smoke", async ({ client, origin, report }) => {
    await client.send("Page.navigate", { url: origin + "/" });
    await waitExpression(client, 'document.documentElement.dataset.appReady === "true"', "app startup", 45000);
    const initial = await evaluate(client, 'Boolean(document.querySelector("h1")?.textContent.trim())');
    if (!initial) throw new Error("The starting view has no heading.");
    await client.send("Page.navigate", { url: origin + "/#/intent" });
    await waitExpression(client, 'document.querySelector("[data-intent-ready=true]") !== null', "Intent Composer", 45000);
    const title = await evaluate(client, 'document.querySelector("h1")?.textContent');
    if (title !== "Intent Composer") throw new Error("Intent route did not open.");
    report.checks.startup = initial;
    report.checks.intent = title;
  });
}
