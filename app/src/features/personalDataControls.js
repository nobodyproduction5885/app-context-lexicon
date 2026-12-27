import { escapeHtml, formatNumber, downloadFilename } from "../ui/components.js";
import { openFormDialog as baseFormDialog } from "../ui/dialog.js";
import { downloadJson } from "../data/export.js";
import { readPersonalFile } from "../data/personalBackup.js";
import { DictionaryError } from "../domain/dictionaryValidation.js";
const openFormDialog = options => baseFormDialog({ ...options, body: '<div class="foundation-dialog stack">' + (options.body ?? '') + '</div>' });
const names = Object.freeze({ captureBatches: "Capture batches", captureItems: "Captures", glossaryEntries: "Glossary entries", definitionVersions: "Accepted definitions",
  definitionJobs: "Definition jobs", definitionProposals: "Definition proposals", learnerProfiles: "Learner profiles", learningStates: "Self-assessments", activityEvents: "Activity events",
  questionBank: "Accepted Practice questions", questionJobs: "Question jobs", questionProposals: "Question proposals", practiceSessions: "Practice sessions", practiceAnswers: "Practice answers", practiceProjections: "Familiarity projections",
  nodes: "Graph nodes", edges: "Graph edges", sources: "Sources", scaffolds: "Scaffolds", collections: "Collections", profiles: "Infusion profiles", generatedInfusions: "Saved infusions", importBatches: "Imports", reviewItems: "Reviews", settings: "Settings" });
const resetNames = Object.freeze({ "restore-demonstration-graph": "Restore demonstration graph", "clear-dictionary-content": "Clear dictionary content", "clear-personal-familiarity": "Clear personal familiarity", "clear-personal-activity": "Clear Practice activity / history", "reset-entire-application": "Reset entire application" });
const checkbox = (name, label, checked = false, required = false) => '<label class="checkbox-row"><input type="checkbox" name="' + name + '" ' + (checked ? 'checked ' : '') + (required ? 'required ' : '') + '/><span>' + escapeHtml(label) + '</span></label>';
export function personalDataError(error) {
  return error instanceof DictionaryError ? error.message : "The operation did not complete. Keep the original file and stored data, then retry. No diagnostic includes your document content.";
}
function inventoryHtml(counts) {
  return '<dl class="foundation-inventory">' + Object.entries(counts).map(([store, count]) => '<div><dt>' + escapeHtml(names[store] ?? store) + '</dt><dd>' + formatNumber(count) + '</dd></div>').join('') + '</dl>';
}
export function impactHtml(impact) {
  if (!impact) return '';
  const summary = impact.summary;
  return '<div class="callout ' + (impact.blocking ? 'warning' : '') + '"><strong>' + (impact.blocking ? 'Canonical references would be lost. The operation is blocked.' : 'All required canonical identities are present.') + '</strong><p>'
    + formatNumber(summary.preservedExactId) + ' exact references retained · ' + formatNumber(summary.orphanRisk) + ' missing · ' + formatNumber(summary.explicitlyRemapped) + ' require a future remapping workflow.</p></div>'
    + (impact.affected.length ? '<details><summary>Inspect affected references (' + formatNumber(impact.affected.length) + (impact.truncated ? ', first 250' : '') + ')</summary><ul class="foundation-reference-list">'
      + impact.affected.map(item => '<li>' + escapeHtml(names[item.store] ?? item.store) + ': <code>' + escapeHtml(item.entityId) + '</code> requires <code>' + escapeHtml(item.nodeId) + '</code></li>').join('') + '</ul></details>' : '');
}
async function reviewPlan({ title, description, confirmation, body, blocking = false }) {
  const result = await openFormDialog({ title, description, body: body + (blocking ? '' : checkbox('confirm-scope', 'I have reviewed this operation and its affected data.', false, true)),
    submitLabel: blocking ? 'Close preview' : confirmation, danger: !blocking, initialFocus: '[data-modal-close]' });
  return !blocking && Boolean(result?.has('confirm-scope'));
}
export async function reviewResetScope(app, scope) {
  const { plan, impact } = await app.repository.resets.planReset(scope);
  if (!await reviewPlan({ title: resetNames[scope], description: plan.consequences, confirmation: plan.confirmation,
    body: inventoryHtml(Object.fromEntries(plan.counts.map(item => [item.store, item.count]))) + impactHtml(impact), blocking: plan.blocking })) return false;
  await app.repository.resets.commitReset(plan, plan.confirmation);
  app.notify('Reset completed', resetNames[scope], 'success'); return true;
}
export async function reviewGraphImpact(impact, description) {
  const form = await openFormDialog({ title: impact.blocking ? 'Graph replacement is blocked' : 'Replace graph from this validated pack?', description,
    body: impactHtml(impact), submitLabel: impact.blocking ? 'Close preview' : 'Replace graph data', danger: !impact.blocking });
  return !impact.blocking && Boolean(form);
}
async function restorePersonal(app, raw) {
  const options = await openFormDialog({ title: 'Preview personal backup', description: 'A compatible graph must already contain every required canonical ID. This restores dictionary and learning data only.',
    body: '<label class="field">Restore mode<select class="select" name="mode"><option value="personal-replace">Replace personal data</option><option value="personal-merge">Merge identical and new personal records</option></select></label>', submitLabel: 'Validate and preview' });
  if (!options) return false;
  const plan = await app.repository.personal.planPersonalBackupRestore(raw, { mode: options.get('mode') });
  const body = '<h3>Incoming personal inventory</h3>' + inventoryHtml(plan.inventory) + '<h3>Current personal inventory</h3>' + inventoryHtml(plan.existingInventory)
    + impactHtml(plan.impact) + '<p>Declared exclusions: ' + escapeHtml(plan.exclusions.join(', ') || 'none') + '.</p><p>A successful change keeps one personal recovery snapshot for this session.</p>';
  if (!await reviewPlan({ title: 'Review personal restore', description: 'Review both inventories before committing this independent personal-data scope.', body,
    confirmation: plan.confirmation, blocking: plan.blocking })) return false;
  const result = await app.repository.personal.commitPersonalBackupRestore(plan);
  app.notify('Personal backup restored', result.replayed ? 'The same data is already present.' : 'The personal inventory was restored. Session recovery is available.', 'success'); return true;
}
async function importGlossary(app, raw) {
  const options = await openFormDialog({ title: 'Preview glossary pack', description: 'Import accepted definitions for existing canonical IDs. Personal tags, favorites, self-assessment, and activity are excluded.',
    body: checkbox('prefer', 'Use the incoming preferred definition when reusing an existing glossary entry.'), submitLabel: 'Validate and preview' });
  if (!options) return false;
  const decisions = { entryDecisions: {}, definitionDecisions: {}, preferIncoming: options.has('prefer') };
  let plan = await app.repository.personal.planGlossaryPackImport(raw, decisions);
  while (plan.conflictCount) {
    const fields = plan.conflicts.map((item, i) => '<label class="field foundation-reference-list">' + escapeHtml(names[item.store]) + ': ' + escapeHtml(item.id)
      + '<select class="select" name="conflict-' + i + '" required><option value="">Choose a decision</option><option value="skip">Skip this incoming record</option>'
      + (item.store === 'definitionVersions' ? '<option value="version">Create a separate immutable version</option>' : '') + '</select></label>').join('');
    const result = await openFormDialog({ title: 'Resolve glossary conflicts', description: formatNumber(plan.conflictCount) + ' conflicts remain. Up to 250 are shown per preview. Existing immutable content is preserved.', body: fields, submitLabel: 'Revalidate decisions' });
    if (!result) return false;
    plan.conflicts.forEach((item, i) => { decisions[item.store === 'definitionVersions' ? 'definitionDecisions' : 'entryDecisions'][item.id] = result.get('conflict-' + i); });
    plan = await app.repository.personal.planGlossaryPackImport(raw, decisions);
  }
  if (!await reviewPlan({ title: 'Review glossary import', description: 'Only accepted glossary entries and immutable definition versions are affected. Canonical graph content is preserved.',
    body: inventoryHtml(plan.counts) + impactHtml(plan.impact), confirmation: 'Import accepted glossary material', blocking: plan.blocking })) return false;
  const result = await app.repository.personal.commitGlossaryPackImport(plan);
  app.notify('Glossary pack imported', result.changed ? formatNumber(result.definitionVersions) + ' new immutable versions.' : 'The same accepted material is already present.', 'success'); return true;
}
export async function renderPersonalDataControls(container, app) {
  const service = app.repository.personal, inventory = await service.inventory();
  if (!container.isConnected) return;
  container.innerHTML = '<section class="grid-even foundation-controls" aria-label="Dictionary and personal data operations">'
    + '<article class="panel"><div class="panel-header"><div><h2>Dictionary and learning data</h2><p>Kept separately from ordinary graph snapshots and graph packs.</p></div></div><div class="panel-body stack">'
    + '<p role="status" data-migration-status="' + escapeHtml(inventory.migration?.status ?? 'pending') + '">Storage version 2 · Foundation migration: ' + escapeHtml(inventory.migration?.status ?? 'pending') + '</p>'
    + inventoryHtml(inventory.counts) + '<button class="btn" data-personal-action="refresh">Refresh inventory</button></div></article>'
    + '<article class="panel"><div class="panel-header"><div><h2>Personal backups</h2><p>Preserve the declared personal zone, with explicit privacy options.</p></div></div><div class="panel-body stack">'
    + '<p>Restore requires a compatible graph with the same canonical IDs. Export your graph pack separately when moving to another browser.</p>'
    + '<button class="btn btn-primary" data-personal-action="export-backup">Export personal backup</button><button class="btn" data-personal-action="choose-backup">Preview personal backup</button><input type="file" accept=".json" id="personal-backup-file" hidden />'
    + (service.personalRecoverySnapshot ? '<button class="btn" data-personal-action="recover-personal">Undo last personal restore</button>' : '')
    + '</div></article><article class="panel"><div class="panel-header"><div><h2>Glossary interchange</h2><p>Share accepted definitions with minimal attribution.</p></div></div><div class="panel-body stack">'
    + '<p>Personal tags, favorites, capture history, learner state, and activity stay out of glossary packs. Conflicts require explicit decisions.</p><button class="btn" data-personal-action="export-glossary">Export glossary pack</button>'
    + '<button class="btn" data-personal-action="choose-glossary">Preview glossary pack</button><input type="file" accept=".json" id="glossary-pack-file" hidden /></div></article>'
    + '<article class="panel"><div class="panel-header"><div><h2>Scoped resets</h2><p>Review exact affected stores and counts before each independent confirmation.</p></div></div><div class="panel-body stack">'
    + '<label class="field">Reset scope<select class="select" id="personal-reset-scope">' + Object.entries(resetNames).map(([value, label]) => '<option value="' + value + '">' + label + '</option>').join('') + '</select></label>'
    + '<button class="btn btn-danger" data-personal-action="preview-reset">Preview reset scope</button><p>Graph-only operations are blocked if personal records require an ID that would disappear.</p></div></article></section>';
  const refresh = async () => { await app.reload(); };
  let actionRunning = false;
  container.onclick = async event => {
    const target = event.target.closest('[data-personal-action]');
    if (!target || actionRunning) return;
    actionRunning = true; target.setAttribute("aria-busy", "true");
    try {
      const action = target.dataset.personalAction;
      if (action === 'choose-backup' || action === 'choose-glossary') container.querySelector(action === 'choose-backup' ? '#personal-backup-file' : '#glossary-pack-file').click();
      if (action === 'refresh') await renderPersonalDataControls(container, app);
      if (action === 'export-backup') {
        const options = await openFormDialog({ title: 'Export personal backup', description: 'Choose what leaves this browser. Credentials and general application settings are never included. Excluding source context also excludes context-bearing jobs and their proposals.',
          body: '<div class="stack">' + checkbox('raw', 'Include raw captured terms and text') + checkbox('context', 'Include explicitly recorded source context')
            + checkbox('jobs', 'Include completed definition jobs', true) + checkbox('rejected', 'Include rejected proposals') + '</div>', submitLabel: 'Export personal backup' });
        if (options) {
          const backup = await service.exportPersonalBackup({ includeRawCaptureText: options.has('raw'), includeSourceContext: options.has('context'), includeCompletedJobs: options.has('jobs'), includeRejectedProposals: options.has('rejected') });
          downloadJson(downloadFilename('context-lexicon-personal-backup'), backup); app.notify('Personal backup exported', 'Keep the file private and retain a compatible graph pack.', 'success');
        }
      }
      if (action === 'export-glossary') { downloadJson(downloadFilename('context-lexicon-glossary-pack'), await service.exportGlossaryPack()); app.notify('Glossary pack exported', 'Accepted definitions and portable glossary entries only.', 'success'); }
      if (action === 'preview-reset' && await reviewResetScope(app, container.querySelector('#personal-reset-scope').value)) await refresh();
      if (action === 'recover-personal' && await reviewPlan({ title: 'Undo last personal restore', description: 'Restore the personal snapshot retained before the last successful restore. Required canonical IDs are rechecked at commit.', confirmation: 'Restore prior personal data', body: '<p>This affects the personal scope and consumes its session recovery snapshot.</p>' })) { await service.restoreLastPersonalRecovery(); await refresh(); app.notify('Personal recovery completed', 'The session snapshot was restored.', 'success'); }
    } catch (error) { app.notify('Personal data operation failed', personalDataError(error), 'error'); }
    finally { actionRunning = false; target.removeAttribute("aria-busy"); }
  };
  for (const [selector, kind, run] of [['#personal-backup-file', 'personal', restorePersonal], ['#glossary-pack-file', 'glossary', importGlossary]]) {
    container.querySelector(selector).onchange = async event => {
      const file = event.target.files?.[0]; if (!file) return;
      try { if (await run(app, await readPersonalFile(file, kind))) await refresh(); }
      catch (error) { app.notify('File preview failed', personalDataError(error), 'error'); }
      finally { event.target.value = ''; }
    };
  }
}
