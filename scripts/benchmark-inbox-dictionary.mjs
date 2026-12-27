import { runBrowserHarness, evaluate, waitExpression } from "./dictionary-browser-harness.mjs";
import { inboxDictionaryScaleWorkflow } from "./inbox-dictionary-scale-workflow.mjs";
await runBrowserHarness("inbox-dictionary-scale", async ({ client, origin, report }) => {
  await client.send("Page.navigate", { url: origin + "/#/dashboard" });
  await waitExpression(client, "Boolean(globalThis.contextLexicon?.snapshot) && document.documentElement.dataset.appReady === 'true'", "scale application");
  report.checks.scale = await evaluate(client, "(" + inboxDictionaryScaleWorkflow.toString() + ")()", 600000);
});
