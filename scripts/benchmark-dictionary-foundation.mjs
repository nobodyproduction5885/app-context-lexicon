import { runBrowserHarness, evaluate, waitExpression } from "./dictionary-browser-harness.mjs";
import { foundationScaleWorkflow } from "./dictionary-scale-workflow.mjs";
await runBrowserHarness('dictionary-scale', async ({ client, origin, report }) => {
  await client.send('Page.navigate', { url: origin + '/__health' });
  await waitExpression(client, "location.pathname === '/__health' && document.readyState === 'complete'", 'scale origin');
  report.checks.scale = await evaluate(client, '(' + foundationScaleWorkflow.toString() + ')()', 600000);
});
