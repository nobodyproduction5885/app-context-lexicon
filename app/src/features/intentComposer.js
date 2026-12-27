import {
  INTENT_GROUPS, INTENT_LIMITS, INTENT_REQUEST_VERSION,
  suggestIntentTerms, composeIntentSelection, surveyIntentGraph
} from "../domain/intentSuggestions.js";
import { button, downloadFilename, escapeHtml, pageHeader } from "../ui/components.js";
import { downloadJson } from "../data/export.js";
import {
  MAX_INTENT_CHARACTERISTICS_CHARACTERS, previewIntentCharacteristics
} from "../domain/intentCharacteristics.js";

function workspaceState(app) {
  app.state.intentComposer ??= {
    query: "", maximumResults: 12, minimumConfidence: 0.5,
    sourceNodeId: null, result: null, selected: [], status: "",
    characteristicsText: "", characteristicsPlan: null, characteristicsError: "",
    snapshotReference: app.snapshot
  };
  const state = app.state.intentComposer;
  if (state.snapshotReference !== app.snapshot) {
    // Any repository reload may have replaced or remapped canonical IDs.
    // Refuse to export stale relation evidence after a graph refresh.
    state.result = null;
    state.sourceNodeId = null;
    state.selected = [];
    state.characteristicsPlan = null;
    state.characteristicsError = "";
    state.status = "Graph was refreshed. Review canonical relationships again before copying.";
    state.snapshotReference = app.snapshot;
  }
  return state;
}

function selectedIndex(rows, nodeId) {
  return rows.findIndex(row => row.nodeId === nodeId);
}

function reviewResults(state) {
  const result = state.result;
  if (!result) return '<p class="muted">Enter a word or short phrase, then select Find terms. Suggestions come only from curated graph relationships.</p>';
  if (result.status === "no-match") {
    return '<div class="callout warning"><strong>No canonical phrase matched</strong><p>No synonym or similar meaning was invented. Explore existing evidence below, or inspect a proposed vocabulary example in Import Studio. No sample data is accepted automatically.</p><a href="#/import">Open Import Studio</a></div>';
  }
  if (result.status === "ambiguous") {
    return '<div class="stack-sm"><p>Several canonical senses use this label. Choose the intended sense before asking for alternatives.</p>' +
      '<label class="field"><span>Canonical sense</span><select class="select" id="intent-sense"><option value="">Choose a sense</option>' +
      result.senses.map(sense => '<option value="' + escapeHtml(sense.nodeId) + '">' +
        escapeHtml(sense.label + " · " + sense.kind + " · " + sense.nodeId) + '</option>').join("") +
      '</select></label>' +
      (result.moreSenses ? '<p class="callout warning">Only the first 16 stable-ID senses are listed; refine this phrase to review the others.</p>' : "") +
      '</div>';
  }
  if (result.status === "no-evidence") {
    return '<div class="callout"><strong>Curated phrase found; no supported direct evidence</strong><p>The graph contains this concept but no active relationship that meets the chosen confidence threshold. Nothing was inferred from word length, rarity or academic register.</p></div>';
  }
  const checked = new Set(state.selected.map(row => row.nodeId));
  let index = 0;
  const groups = INTENT_GROUPS.map(group => {
    const rows = result.suggestions.filter(row => row.group === group.id);
    if (!rows.length) return "";
    const items = rows.map(row => {
      const itemIndex = result.suggestions.indexOf(row);
      const marked = checked.has(row.nodeId);
      const disabled = row.conflict || (state.selected.length >= INTENT_LIMITS.maximumSelected && !marked);
      index += 1;
      return '<li class="intent-suggestion">' +
        '<label class="checkbox-row">' +
        '<input type="checkbox" data-intent-index="' + itemIndex + '"' +
          (marked ? ' checked' : "") + (disabled ? ' disabled' : "") + '/>' +
        '<span class="intent-suggestion-content"><strong>' + escapeHtml(row.label) + '</strong>' +
        '<span class="muted">' + escapeHtml(row.meaning || "No short meaning is recorded for this node.") + '</span>' +
        '<span class="field-help">' + escapeHtml(row.why) + '</span>' +
        '<span class="field-help">Relation ' + escapeHtml(row.relationType) +
          ' · edge ' + escapeHtml(row.edgeId) + ' · confidence ' +
          escapeHtml(row.confidence === null ? "unrecorded" : Math.round(row.confidence * 100) + "%") +
          (row.provenanceSourceIds.length ? ' · source IDs ' +
            escapeHtml(row.provenanceSourceIds.join(", ")) : " · no source ID recorded") + '</span>' +
        (row.conflict ? '<strong class="intent-conflict">Conflicting synonym and contrast claims. Resolve the canonical relationship before selecting.</strong>' : "") +
        '</span></label></li>';
    }).join("");
    return '<section class="intent-group" aria-labelledby="intent-group-' + group.id + '">' +
      '<h3 id="intent-group-' + group.id + '">' + escapeHtml(group.title) + '</h3>' +
      '<p class="field-help">' + escapeHtml(group.description) + '</p>' +
      '<ul class="intent-suggestion-list">' + items + '</ul></section>';
  }).filter(Boolean).join("");
  const note = result.truncated
    ? '<p class="callout warning">Showing the first ' + result.suggestions.length +
      ' of ' + result.availableCount + ' direct-evidence suggestions, in deterministic group order.</p>'
    : '<p class="muted">' + result.suggestions.length + ' direct-evidence suggestions from the current local graph.</p>';
  return '<div class="stack intent-result-groups">' +
    '<p>Source: <strong>' + escapeHtml(result.source.label) + '</strong> (' +
    escapeHtml(result.source.nodeId) + '). Relationships describe possibilities, not interchangeable substitutions.</p>' +
    (result.warnings.length ? '<div class="callout warning">Some graph edges disagree about synonymy and contrast. Affected terms cannot be selected until the relationship is curated.</div>' : "") +
    note + groups + '</div>';
}


function coverageMarkup(coverage) {
  const summary = coverage.anchorsWithEvidence
    ? coverage.anchorsWithEvidence + " accepted concepts have supported direct relationships; " +
      coverage.anchorsWithSynonyms + " have direct synonym evidence."
    : "No accepted concepts currently have a supported direct relationship.";
  const candidates = coverage.anchors.length
    ? '<div class="intent-anchor-list" aria-label="Available evidence-backed starting concepts">' +
      coverage.anchors.map(item =>
        '<button type="button" class="btn btn-sm" data-intent-anchor="' +
        escapeHtml(item.nodeId) + '" aria-label="Explore ' +
        escapeHtml(item.label) + '">' + escapeHtml(item.label) +
        ' · ' + item.availableCount + '</button>'
      ).join("") + '</div>'
    : '<p class="muted">No eligible starting concepts at this confidence threshold.</p>';
  return '<article class="panel intent-coverage" data-intent-coverage="true">' +
    '<div class="panel-header"><div><h2>Explore what is already known</h2>' +
    '<p>Read-only inventory of accepted direct graph evidence, not new claims.</p></div></div>' +
    '<div class="panel-body stack-sm"><p class="muted">' + escapeHtml(summary) +
    ' These counts describe your eligible graph, not dictionary completeness.</p>' + candidates +
    (coverage.anchorsWithSynonyms === 0
      ? '<div class="callout warning"><strong>No direct synonyms recorded</strong><p>Related concepts are not automatically synonyms. The optional expression example below demonstrates the distinction if you choose to review and import it.</p></div>'
      : "") +
    '<p class="field-help">Showing up to eight deterministic starting concepts. Select one to inspect its actual canonical relationships.</p>' +
    '<div class="page-actions"><a class="btn btn-sm" href="#/import">Open Import Studio for the optional expression example</a></div>' +
    '<p class="field-help">Choose “Expression example,” then Analyze input. Nothing is committed automatically; all identity and edge decisions stay yours.</p></div></article>';
}

function selectedMarkup(state) {
  if (!state.selected.length) {
    return '<p class="muted">No characteristics selected. Check only the meanings you want to keep. You can search another phrase without losing your selection.</p>';
  }
  const payload = composeIntentSelection(state.selected);
  return '<div class="stack-sm"><ol class="intent-selected-items">' +
    state.selected.map((row, index) => '<li><span><strong>' + escapeHtml(row.label) +
      '</strong><small> · ' + escapeHtml(row.group) + ' · ' + escapeHtml(row.nodeId) + '</small></span>' +
      '<div class="page-actions">' +
      '<button type="button" class="btn btn-sm" data-intent-move="up:' + index +
      '" aria-label="Move ' + escapeHtml(row.label) + ' earlier"' +
      (index === 0 ? " disabled" : "") + '>Up</button>' +
      '<button type="button" class="btn btn-sm" data-intent-move="down:' + index +
      '" aria-label="Move ' + escapeHtml(row.label) + ' later"' +
      (index === state.selected.length - 1 ? " disabled" : "") + '>Down</button>' +
      '<button type="button" class="btn btn-sm" data-intent-remove="' + index +
      '" aria-label="Remove ' + escapeHtml(row.label) + '">Remove</button></div></li>').join("") +
    '</ol><label class="field"><span>Copy-ready characteristics (read-only)</span>' +
    '<textarea id="intent-copy-ready" class="textarea" readonly>' +
    escapeHtml(payload.text) + '</textarea></label>' +
    '<div class="page-actions">' +
    button({ label: "Copy selected words", action: "intent-copy", iconName: "copy", style: "primary" }) +
    button({ label: "Export reviewed selection", action: "intent-export", iconName: "download" }) +
    button({ label: "Clear selection", action: "intent-clear-selection" }) +
    '</div></div>';
}


function characteristicsMarkup(state) {
  if (state.characteristicsError) {
    return '<div role="alert" class="callout warning">' +
      escapeHtml(state.characteristicsError) + '</div>';
  }
  const plan = state.characteristicsPlan;
  if (!plan) return '<p class="muted">No list has been explored. Each phrase must match accepted local graph evidence; absent meanings stay absent.</p>';

  const explanation = item => {
    if (item.status === "ambiguous") {
      return item.listedSenseCount + (item.moreSenses ? "+" : "") +
        " canonical senses. Inspect and choose an exact sense.";
    }
    if (item.status === "no-match")
      return "No accepted exact match. No replacement was invented.";
    if (item.status === "no-evidence")
      return "Accepted phrase found, but no supported direct relationship.";
    return item.availableCount + " direct-evidence suggestions" +
      (item.truncated ? " (preview limited)" : "") +
      (item.hasConflictingEvidence ? "; conflicting evidence requires curation" : "") +
      (item.previewGroups.length ? "; groups: " + item.previewGroups.join(", ") : "") + ".";
  };
  return '<p class="field-help">These are independent lookups, in your order—not an inferred meaning for the whole sentence. Inspect each before selecting anything.</p>' +
    '<ol class="intent-selected-items">' +
    plan.items.map((item, index) =>
      '<li><span><strong>' + escapeHtml(item.phrase) + '</strong>' +
      '<small> · ' + escapeHtml(item.status) + '</small>' +
      '<span class="field-help">' + escapeHtml(explanation(item)) + '</span></span>' +
      '<div class="page-actions"><button type="button" class="btn btn-sm" data-intent-characteristic="' +
      index + '" aria-label="Inspect characteristic ' + escapeHtml(item.phrase) +
      '">Inspect</button></div></li>'
    ).join("") + '</ol>';
}
function updateCharacteristics(container, state) {
  const box = container.querySelector("#intent-characteristics-results");
  if (box) box.innerHTML = characteristicsMarkup(state);
}

function updateResult(container, state) {
  const box = container.querySelector("#intent-results");
  if (box) box.innerHTML = reviewResults(state);
}
function updateSelection(container, state) {
  const box = container.querySelector("#intent-selected");
  if (box) box.innerHTML = selectedMarkup(state);
}
function announce(container, text) {
  const status = container.querySelector("#intent-status");
  if (status) status.textContent = text;
}
function requestFor(state) {
  return {
    schemaVersion: INTENT_REQUEST_VERSION,
    query: state.query,
    sourceNodeId: state.sourceNodeId,
    maximumResults: state.maximumResults,
    minimumConfidence: state.minimumConfidence
  };
}
function findSuggestions(container, app, state) {
  try {
    const result = suggestIntentTerms({
      nodes: app.snapshot.nodes, edges: app.snapshot.edges,
      request: requestFor(state)
    });
    state.result = result;
    state.status = result.status;
    updateResult(container, state);
    announce(container, result.status === "ready"
      ? result.suggestions.length + " locally curated suggestions available."
      : result.status === "ambiguous" ? "Choose the intended canonical sense."
      : result.status === "no-evidence" ? "No supported direct relationship was found."
      : "No exact canonical phrase was found.");
    (container.querySelector(result.status === "ambiguous" ? "#intent-sense" : "#intent-results-title"))?.focus();
  } catch (error) {
    state.result = null;
    updateResult(container, state);
    announce(container, error.message);
    app.notify("Intent suggestions unavailable", error.message, "error");
    container.querySelector("#intent-query")?.focus();
  }
}

export function renderIntentComposer(container, app) {
  const state = workspaceState(app);
  const coverage = surveyIntentGraph({
    nodes: app.snapshot.nodes,
    edges: app.snapshot.edges,
    minimumConfidence: state.minimumConfidence,
    maximumAnchors: 8
  });
  container.innerHTML = pageHeader(
    "Intent Composer",
    "Find the words for your intended meaning. Suggestions are direct, reviewable canonical relationships—not an automatic rewrite."
  ) + '<section class="grid-2 intent-workspace">' +
    '<div class="stack"><article class="panel">' +
    '<div class="panel-header"><div><h2>Find a meaning</h2><p>One exact word or short phrase at a time. Multiple selected characteristics can be combined manually.</p></div></div>' +
    '<div class="panel-body stack">' +
    '<form id="intent-form" class="stack-sm">' +
    '<label class="field"><span>Word or phrase</span>' +
    '<input class="input" id="intent-query" name="query" type="search" required maxlength="160" autocomplete="off"' +
    ' value="' + escapeHtml(state.query) + '" placeholder="Try a term already in your Lexicon" />' +
    '<span class="field-help">Typed text stays local. Unknown or ambiguous meanings are never silently resolved.</span></label>' +
    '<div class="form-grid">' +
    '<label class="field"><span>Maximum suggestions</span><select class="select" id="intent-maximum">' +
    [6, 12, 24].map(value => '<option value="' + value + '"' +
      (state.maximumResults === value ? " selected" : "") + '>' + value + '</option>').join("") +
    '</select></label>' +
    '<label class="field"><span>Minimum graph confidence</span><select class="select" id="intent-confidence">' +
    [[0.5, "50% · default"], [0.75, "75%"], [0.9, "90%"]].map(([value, title]) =>
      '<option value="' + value + '"' +
      (state.minimumConfidence === value ? " selected" : "") + '>' + title + '</option>').join("") +
    '</select></label></div>' +
    '<div class="page-actions"><button type="submit" class="btn btn-primary">Find terms</button>' +
    button({ label: "Dismiss results", action: "intent-dismiss" }) + '</div></form>' +
    '<p id="intent-status" role="status" aria-live="polite" class="muted">' +
    escapeHtml(state.status || "Idle: no graph lookup occurs until you request one.") + '</p>' +
    '</div></article>' +
    '<article class="panel intent-characteristics-panel">' +
    '<div class="panel-header"><div><h2>Explore several characteristics</h2>' +
    '<p>Try “simple, precise, encompassing” without manually searching each phrase. Every match is independent and requires review.</p></div></div>' +
    '<div class="panel-body stack-sm">' +
    '<form id="intent-characteristics-form" class="stack-sm">' +
    '<label class="field"><span>Comma-separated characteristics (up to four)</span>' +
    '<input class="input" type="text" id="intent-characteristics" required autocomplete="off" maxlength="' +
    MAX_INTENT_CHARACTERISTICS_CHARACTERS + '" value="' + escapeHtml(state.characteristicsText) +
    '" placeholder="simple, precise, encompassing" aria-describedby="intent-characteristics-help" />' +
    '<span class="field-help" id="intent-characteristics-help">Only accepted local graph meanings and direct evidence are checked. No automatic synonyms, imports or draft edits.</span></label>' +
    '<div class="page-actions"><button type="submit" class="btn btn-sm">Explore characteristics</button></div></form>' +
    '<div id="intent-characteristics-results" class="stack-sm" aria-live="polite">' +
    characteristicsMarkup(state) + '</div></div></article>' +
    '<article class="panel"><div class="panel-header"><div><h2 id="intent-results-title" tabindex="-1">Suggestions and evidence</h2><p>Separate lexical synonyms from semantic neighbors, specialization and contrast.</p></div></div>' +
    '<div class="panel-body"><div id="intent-results" class="stack">' + reviewResults(state) + '</div></div></article>' +
    coverageMarkup(coverage) +
    '</div><aside class="stack"><article class="panel sticky-panel">' +
    '<div class="panel-header"><div><h2>Selected characteristics</h2><p>Explicitly review, order and copy. Nothing edits an external document.</p></div></div>' +
    '<div class="panel-body"><div id="intent-selected" class="stack">' + selectedMarkup(state) + '</div></div>' +
    '</article><div class="callout"><strong>Intent over impressive vocabulary</strong><p>Long words, rarity and academic register are not evidence of better reasoning. A related concept is not a synonym; conflicting graph evidence is flagged.</p></div>' +
    '</aside></section>';

  container.onsubmit = event => {
    if (event.target?.id === "intent-characteristics-form") {
      event.preventDefault();  // never submit an external page or editor
      state.characteristicsText = container.querySelector("#intent-characteristics").value;
      try {
        state.characteristicsPlan = previewIntentCharacteristics({
          nodes: app.snapshot.nodes, edges: app.snapshot.edges,
          text: state.characteristicsText, minimumConfidence: state.minimumConfidence,
          maximumResults: state.maximumResults
        });
        state.characteristicsError = "";
        updateCharacteristics(container, state);
        announce(container, state.characteristicsPlan.items.length +
          " characteristics inspected against accepted local evidence; choose one to review.");
        container.querySelector('[data-intent-characteristic="0"]')?.focus();
      } catch (error) {
        state.characteristicsPlan = null;
        state.characteristicsError = error.message;
        updateCharacteristics(container, state);
        announce(container, error.message);
      }
      return;
    }
    if (event.target?.id !== "intent-form") return;
    event.preventDefault();  // never submit the surrounding editor or page
    state.query = container.querySelector("#intent-query").value;
    findSuggestions(container, app, state);
  };

  container.oninput = event => {
    if (event.target?.id === "intent-characteristics") {
      state.characteristicsText = event.target.value;
      state.characteristicsPlan = null;
      state.characteristicsError = "";
      updateCharacteristics(container, state);
      announce(container, "Characteristics changed. Explore again before inspecting a plan.");
      return;
    }
    if (event.target?.id !== "intent-query") return;
    state.query = event.target.value;
    state.sourceNodeId = null;
    state.result = null;
    state.status = "Phrase changed. Select Find terms for a new local graph lookup.";
    updateResult(container, state);
    announce(container, state.status);
  };

  container.onchange = event => {
    const target = event.target;
    if (target?.id === "intent-maximum") {
      state.maximumResults = Number(target.value);
      state.result = null;
      state.characteristicsPlan = null;
      state.characteristicsError = "";
      updateResult(container, state);
      updateCharacteristics(container, state);
      announce(container, "Limit changed. Request suggestions again.");
      return;
    }
    if (target?.id === "intent-confidence") {
      state.minimumConfidence = Number(target.value);
      state.result = null;
      state.characteristicsPlan = null;
      state.characteristicsError = "";
      updateResult(container, state);
      state.status = "Confidence threshold changed. Request suggestions again.";
      renderIntentComposer(container, app);
      container.querySelector("#intent-confidence")?.focus();
      return;
    }
    if (target?.id === "intent-sense") {
      if (!target.value) return;
      state.sourceNodeId = target.value;
      findSuggestions(container, app, state);
      return;
    }
    if (!target?.matches("[data-intent-index]") || state.result?.status !== "ready") return;
    const index = Number(target.dataset.intentIndex);
    const row = Number.isSafeInteger(index) ? state.result.suggestions[index] : null;
    if (!row || row.conflict || row.nodeId === state.result.source?.nodeId) {
      target.checked = false;
      return;
    }
    const current = selectedIndex(state.selected, row.nodeId);
    if (target.checked && current < 0 && state.selected.length < INTENT_LIMITS.maximumSelected) {
      state.selected.push(row);
    } else if (!target.checked && current >= 0) {
      state.selected.splice(current, 1);
    } else {
      target.checked = current >= 0;
    }
    updateSelection(container, state);
    announce(container, state.selected.length + " explicitly reviewed characteristics selected.");
  };

  container.onclick = async event => {
    const requestedCharacteristic = event.target.closest("[data-intent-characteristic]")?.dataset.intentCharacteristic;
    if (requestedCharacteristic !== undefined) {
      const index = Number(requestedCharacteristic);
      if (!Number.isSafeInteger(index) || String(index) !== requestedCharacteristic) return;
      const item = state.characteristicsPlan?.items[index];
      if (!item) return;
      state.query = item.phrase;
      state.sourceNodeId = null;  // never implicitly choose between homonymous senses
      const input = container.querySelector("#intent-query");
      if (input) input.value = state.query;
      findSuggestions(container, app, state);
      return;
    }
    const requestedAnchor = event.target.closest("[data-intent-anchor]")?.dataset.intentAnchor;
    if (requestedAnchor !== undefined) {
      const source = app.snapshot.nodes.find(node =>
        node.id === requestedAnchor && node.status === "accepted");
      if (!source) return;
      state.query = source.canonicalLabel;
      state.sourceNodeId = source.id;
      const input = container.querySelector("#intent-query");
      if (input) input.value = state.query;
      findSuggestions(container, app, state);
      return;
    }
    const move = event.target.closest("[data-intent-move]")?.dataset.intentMove;
    const remove = event.target.closest("[data-intent-remove]")?.dataset.intentRemove;
    const action = event.target.closest("[data-action]")?.dataset.action;
    if (move) {
      const [direction, sourceIndex] = move.split(":");
      const index = Number(sourceIndex), next = index + (direction === "up" ? -1 : 1);
      if (Number.isSafeInteger(index) && next >= 0 && next < state.selected.length &&
          ["up", "down"].includes(direction)) {
        [state.selected[index], state.selected[next]] = [state.selected[next], state.selected[index]];
        updateSelection(container, state);
        const focus = container.querySelector('[data-intent-move="' + direction + ':' + next + '"]:not(:disabled)');
        if (focus) focus.focus();
        else container.querySelector("#intent-copy-ready")?.focus();
      }
      return;
    }
    if (remove !== undefined) {
      const index = Number(remove);
      if (Number.isSafeInteger(index) && index >= 0 && index < state.selected.length) {
        state.selected.splice(index, 1);
        updateSelection(container, state);
        updateResult(container, state);
        container.querySelector("#intent-copy-ready, #intent-results-title")?.focus();
        announce(container, "Selection updated without changing source data.");
      }
      return;
    }
    if (action === "intent-dismiss") {
      state.result = null;
      state.sourceNodeId = null;
      state.status = "Suggestions dismissed. Existing selected characteristics are unchanged.";
      updateResult(container, state);
      announce(container, state.status);
      container.querySelector("#intent-query")?.focus();
      return;
    }
    if (action === "intent-clear-selection") {
      state.selected = [];
      updateSelection(container, state);
      updateResult(container, state);
      announce(container, "Selected characteristics cleared; your original text was not changed.");
      container.querySelector("#intent-query")?.focus();
      return;
    }
    if (action !== "intent-copy" && action !== "intent-export") return;
    try {
      const selected = composeIntentSelection(state.selected);
      if (action === "intent-export") {
        downloadJson(downloadFilename("context-lexicon-intent-selection"), selected);
        announce(container, "Reviewed selection exported as a versioned local JSON file.");
      } else if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(selected.text);
        announce(container, "Copied only your explicitly selected words.");
      } else {
        const field = container.querySelector("#intent-copy-ready");
        field?.focus();
        field?.select();
        announce(container, "Clipboard unavailable. Selected text is highlighted for manual copying.");
      }
    } catch (error) {
      announce(container, error.message);
      app.notify("Intent selection unavailable", error.message, "error");
    }
  };
  container.dataset.intentReady = "true";
}
