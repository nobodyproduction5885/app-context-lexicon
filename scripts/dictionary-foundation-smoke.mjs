import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { runBrowserHarness, evaluate, waitExpression } from "./dictionary-browser-harness.mjs";
import { seedVersionOne, foundationWorkflow, migrationFailureWorkflow } from "./dictionary-browser-workflow.mjs";
const must = (condition, message) => { if (!condition) throw new Error(message); };
const ready = "Boolean(globalThis.contextLexicon?.snapshot) && document.documentElement.dataset.appReady === 'true'";
async function reload(client, options, label) {
  await evaluate(client, 'globalThis.foundationReloadMarker=true; true');
  await client.send('Page.reload', options);
  await waitExpression(client, '!globalThis.foundationReloadMarker && ' + ready, label, 30000);
}
async function navigate(client, route) {
  await evaluate(client, 'location.hash=' + JSON.stringify('#/' + route) + '; true');
  await waitExpression(client, 'globalThis.contextLexicon.route === ' + JSON.stringify(route) + ' && !document.querySelector("#workspace .loading-line") && Boolean(document.querySelector("#workspace h1"))', route);
  if (route === 'packs') await waitExpression(client, 'Boolean(document.querySelector("[data-migration-status=complete]"))', 'personal inventory');
}
async function dialog(client, title) {
  await waitExpression(client, 'Boolean(document.querySelector("[role=dialog] h2")?.textContent.includes(' + JSON.stringify(title) + '))', title);
}
async function cancel(client) {
  await client.send('Input.dispatchKeyEvent', {type:'keyDown', key:'Escape', code:'Escape', windowsVirtualKeyCode:27});
  await client.send('Input.dispatchKeyEvent', {type:'keyUp', key:'Escape', code:'Escape', windowsVirtualKeyCode:27});
  await waitExpression(client, '!document.querySelector("[role=dialog]")', 'dialog dismissal');
}
async function submit(client) { await evaluate(client, 'document.querySelector("form[role=dialog]").requestSubmit(); true'); }
async function attach(client, selector, fixture) {
  await evaluate(client, '(() => { const input = document.querySelector(' + JSON.stringify(selector) + '); const transfer = new DataTransfer(); transfer.items.add(new File([JSON.stringify(globalThis.foundationFixture[' + JSON.stringify(fixture) + '])], "synthetic-foundation.json", {type:"application/json"})); input.files = transfer.files; input.dispatchEvent(new Event("change", {bubbles:true})); return true; })()');
}
function containment() {
  const failures = [];
  for (const panel of document.querySelectorAll('.foundation-controls .panel, .modal:has(.foundation-dialog)')) {
    const outer = panel.getBoundingClientRect();
    for (const child of panel.querySelectorAll('*')) {
      if (!child.getClientRects().length || getComputedStyle(child).display === 'none') continue;
      const rect = child.getBoundingClientRect();
      if (rect.width > 0 && (rect.left < outer.left - 1 || rect.right > outer.right + 1)) failures.push({ tag: child.tagName, className: child.className });
    }
    if (panel.scrollWidth > panel.clientWidth + 1) failures.push({ panel: panel.className });
  }
  return { viewportWidth: innerWidth, documentWidth: document.documentElement.scrollWidth, failures: failures.slice(0, 20), theme: document.documentElement.dataset.theme,
    focusInsideDialog: !document.querySelector('[role=dialog]') || document.querySelector('[role=dialog]').contains(document.activeElement),
    operationalPanelCount: document.querySelectorAll('.foundation-controls .panel').length };
}
await runBrowserHarness('dictionary-foundation', async ({ client, origin, report, reportDirectory }) => {
  await client.send('Page.navigate', { url: origin + '/__health' });
  await waitExpression(client, "location.pathname === '/__health' && document.readyState === 'complete'", 'fixture origin');
  const previous = await evaluate(client, '(' + seedVersionOne.toString() + ')()'); must(previous.version === 1, 'Fixture was not a real version-1 database.');
  await client.send('Page.navigate', { url: origin + '/#/dashboard' }); await waitExpression(client, ready, 'upgraded application');
  await waitExpression(client, 'globalThis.contextLexiconDiagnostics?.serviceWorker?.status === "ready" && Boolean(navigator.serviceWorker.controller)', 'initial offline installation', 45000);
  const preserved = await evaluate(client, '(async () => { const {canonicalJson,sha256}=await import("/src/domain/dictionaryValidation.js"); const records=' + JSON.stringify(previous.records) + '; for(const [store,items] of Object.entries(records)) for(const item of items) { const current=await contextLexicon.repository.database.get(store,item.id); if(await sha256(canonicalJson(current))!==item.hash) return {ok:false,store}; } return {ok:true}; })()');
  must(preserved.ok, 'A preexisting version-1 record changed in ' + preserved.store);
  report.checks.migration = { fromVersion: 1, toVersion: 6, allOriginalRecordsPreserved: true, previousCounts: previous.counts };
  report.checks.migrationFailures = await evaluate(client, '(' + migrationFailureWorkflow.toString() + ')()');
  Object.assign(report.checks, await evaluate(client, '(' + foundationWorkflow.toString() + ')()'));
  const fixture = await evaluate(client, 'globalThis.foundationFixture');
  report.checks.themeMatrix = [];
  for (const theme of ['light', 'dark']) {
    await evaluate(client, 'if (document.documentElement.dataset.theme !== ' + JSON.stringify(theme) + ') document.querySelector("[data-action=toggle-theme]").click(); true');
    await reload(client, {}, 'theme reload');
    must(await evaluate(client, 'document.documentElement.dataset.theme === ' + JSON.stringify(theme) + ' && localStorage.getItem("context-lexicon.theme.v1") === ' + JSON.stringify(theme)), 'Theme choice did not persist.');
    await evaluate(client, 'globalThis.foundationFixture=' + JSON.stringify(fixture) + '; true');
    for (const [width, height] of [[1440,1000],[720,500],[390,844],[320,844]]) {
      await client.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
      const cell = { theme, width, height, routes: [], dialogs: [] };
      for (const route of ['dashboard','library','import','graph','scaffolds','composer','review','packs']) {
        await navigate(client, route); cell.routes.push(route);
        const navigation = await evaluate(client, `(async () => {
          const { ROUTES } = await import("/src/app/router.js");
          const registered = Object.keys(ROUTES);
          const visible = [...document.querySelectorAll(".sidebar-nav [data-route]")].map(item => item.dataset.route);
          const required = ["dashboard","library","import","graph","scaffolds","composer","review","packs","inbox","dictionary","practice","progress","intent"];
          return {
            complete: required.every(route => registered.includes(route) && visible.includes(route)) &&
              registered.length === visible.length &&
              new Set(visible).size === visible.length &&
              registered.every(route => visible.includes(route)),
            registered, visible
          };
        })()`);
        must(navigation.complete, 'Required routes, registered routes, and unique sidebar navigation disagree: ' + JSON.stringify(navigation));
      }
      let bounded = await evaluate(client, '(' + containment.toString() + ')()');
      must(bounded.documentWidth <= width + 1 && bounded.failures.length === 0 && bounded.operationalPanelCount === 4, 'Operational panel containment: ' + JSON.stringify(bounded));
      await evaluate(client, 'document.querySelector("#personal-data-controls").scrollIntoView({block:"start"}); window.scrollBy(0,-76); true');
      const panelImage = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false });
      await writeFile(join(reportDirectory, 'foundation-' + theme + '-' + width + '.png'), Buffer.from(panelImage.data, 'base64'));
      const checkDialog = async label => {
        bounded = await evaluate(client, '(' + containment.toString() + ')()');
        must(bounded.failures.length === 0 && bounded.documentWidth <= width + 1 && bounded.focusInsideDialog && bounded.theme === theme, 'Dialog containment/focus: ' + label + ' ' + JSON.stringify(bounded));
        for (const modifiers of [0, 8]) {
          await client.send('Input.dispatchKeyEvent', {type:'keyDown', key:'Tab', code:'Tab', windowsVirtualKeyCode:9, modifiers});
          await client.send('Input.dispatchKeyEvent', {type:'keyUp', key:'Tab', code:'Tab', windowsVirtualKeyCode:9, modifiers});
          must(await evaluate(client, 'document.querySelector("[role=dialog]").contains(document.activeElement)'), 'Keyboard focus escaped the operational dialog.');
        }
        cell.dialogs.push(label);
      };
      await evaluate(client, 'document.querySelector("[data-personal-action=export-backup]").click(); true'); await dialog(client, 'Export personal backup'); await checkDialog('backup privacy'); await cancel(client);
      await attach(client, '#personal-backup-file', 'backup'); await dialog(client, 'Preview personal backup'); await checkDialog('restore options'); await submit(client); await dialog(client, 'Review personal restore'); await checkDialog('restore inventory');
      if (theme === 'light' && width === 1440) {
        await evaluate(client, 'document.querySelector("[name=confirm-scope]").checked=true; true'); await submit(client);
        await waitExpression(client, 'document.body.innerText.includes("Personal backup restored") && Boolean(document.querySelector("[data-personal-action=recover-personal]"))', 'UI personal restore');
        await evaluate(client, 'document.querySelector("[data-personal-action=recover-personal]").click(); true'); await dialog(client, 'Undo last personal restore'); await checkDialog('personal recovery'); await cancel(client);
      } else await cancel(client);
      await attach(client, '#glossary-pack-file', 'glossary'); await dialog(client, 'Preview glossary pack'); await checkDialog('glossary options'); await submit(client); await dialog(client, 'Review glossary import'); await checkDialog('glossary inventory'); await cancel(client);
      for (const scope of ['restore-demonstration-graph','clear-dictionary-content','clear-personal-familiarity','clear-personal-activity','reset-entire-application']) {
        await evaluate(client, 'document.querySelector("#personal-reset-scope").value=' + JSON.stringify(scope) + '; document.querySelector("[data-personal-action=preview-reset]").click(); true');
        await waitExpression(client, 'Boolean(document.querySelector(".foundation-dialog"))', scope); await checkDialog(scope);
        if (scope === 'restore-demonstration-graph') must(await evaluate(client, 'document.querySelector("[role=dialog]").innerText.includes("operation is blocked")'), 'Orphan risk was not visible in the reset preview.');
        if (scope === 'reset-entire-application') { const image = await client.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false }); await writeFile(join(reportDirectory, 'foundation-reset-' + theme + '-' + width + '.png'), Buffer.from(image.data, 'base64')); }
        await cancel(client);
      }
      cell.componentContainment = true; cell.keyboardFocus = true; report.checks.themeMatrix.push(cell);
    }
  }
  await navigate(client, 'packs'); await waitExpression(client, 'Boolean(navigator.serviceWorker.controller)', 'offline worker control');
  report.offlineEventStart = client.events.length;
  await client.send('Network.emulateNetworkConditions', { offline: true, latency: 0, downloadThroughput: 0, uploadThroughput: 0 });
  await reload(client, {}, 'offline reload');
  await waitExpression(client, 'Boolean(document.querySelector("[data-migration-status=complete]"))', 'offline operational panels');
  must(await evaluate(client, 'document.documentElement.dataset.theme === "dark"'), 'Offline theme persistence failed.');
  report.checks.offline = { reload: true, themePersisted: true, operationalPanels: true };
  report.offlineEventEnd = client.events.length;
  await client.send('Network.emulateNetworkConditions', { offline: false, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
});
