import { escapeHtml } from "./components.js";

const COLORS = {
  domain: "#6f55d9",
  concept: "#426fe0",
  standard: "#c77a13",
  technology: "#0f9488",
  method: "#16875b",
  process: "#287eb8",
  prefix: "#14a092",
  suffix: "#14a092",
  root: "#14a092",
  acronym: "#b85b24",
  abbreviation: "#b85b24",
  phrase: "#67768b",
  lexeme: "#42536a"
};

function layoutGraph(nodes, distances, width = 1200, height = 760) {
  const center = { x: width / 2, y: height / 2 };
  const groups = new Map();
  for (const node of nodes) {
    const distance = distances?.get(node.id) ?? (node.kind === "domain" ? 0 : 2);
    if (!groups.has(distance)) groups.set(distance, []);
    groups.get(distance).push(node);
  }
  const positioned = [];
  const levels = [...groups.keys()].sort((a, b) => a - b);
  for (const level of levels) {
    const group = groups.get(level).sort((a, b) => a.canonicalLabel.localeCompare(b.canonicalLabel) || String(a.id).localeCompare(String(b.id)));
    const radius = level === 0 ? Math.min(70, group.length * 22) : 130 + (level - 1) * 150;
    group.forEach((node, index) => {
      const angle = group.length === 1 ? -Math.PI / 2 : (Math.PI * 2 * index) / group.length - Math.PI / 2;
      const jitter = ((index % 3) - 1) * 12;
      positioned.push({
        ...node,
        x: center.x + (level === 0 ? Math.cos(angle) * radius : Math.cos(angle) * (radius + jitter)),
        y: center.y + (level === 0 ? Math.sin(angle) * radius : Math.sin(angle) * (radius + jitter)),
        graphDistance: level
      });
    });
  }
  return positioned;
}

function truncate(value, max = 27) {
  const text = String(value ?? "");
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function relationshipIndex(edges) {
  const index = new Map();
  for (const edge of edges) {
    if (!index.has(edge.sourceNodeId)) index.set(edge.sourceNodeId, []);
    if (!index.has(edge.targetNodeId)) index.set(edge.targetNodeId, []);
    index.get(edge.sourceNodeId).push({ edge, direction: "outgoing", otherNodeId: edge.targetNodeId });
    index.get(edge.targetNodeId).push({ edge, direction: "incoming", otherNodeId: edge.sourceNodeId });
  }
  return index;
}

function accessibleNodeLabel(node, relations, nodeById, selected, seeded) {
  const states = [seeded ? "exploration seed" : "", selected ? "selected" : ""].filter(Boolean);
  const summaries = relations.slice(0, 4).map(({ edge, direction, otherNodeId }) => {
    const other = nodeById.get(otherNodeId)?.canonicalLabel ?? "unknown node";
    const relation = String(edge.relationType ?? "related").replaceAll("_", " ").toLocaleLowerCase();
    const confidence = Math.round(Number(edge.confidence ?? 0) * 100);
    return `${direction} ${relation} ${direction === "outgoing" ? "to" : "from"} ${other} at ${confidence} percent confidence`;
  });
  const relationshipText = relations.length
    ? `${relations.length} visible relationship${relations.length === 1 ? "" : "s"}: ${summaries.join("; ")}${relations.length > summaries.length ? "; additional relationships available in the text view" : ""}`
    : "no visible relationships";
  return `${node.canonicalLabel}, ${node.kind}${states.length ? `, ${states.join(", ")}` : ""}, ${relationshipText}`;
}

export function mountGraph(container, options) {
  const width = 1200;
  const height = 760;
  const positioned = layoutGraph(options.nodes, options.distances, width, height);
  const nodeById = new Map(positioned.map((node) => [node.id, node]));
  const relevantEdges = options.edges.filter((edge) => nodeById.has(edge.sourceNodeId) && nodeById.has(edge.targetNodeId));
  const relationsByNode = relationshipIndex(relevantEdges);
  const seedNodeIds = new Set(options.seedNodeIds ?? []);
  const initialFocusId = options.focusedNodeId && nodeById.has(options.focusedNodeId)
    ? options.focusedNodeId
    : options.selectedNodeId && nodeById.has(options.selectedNodeId)
      ? options.selectedNodeId
      : positioned[0]?.id;

  const edgeMarkup = relevantEdges.map((edge) => {
    const source = nodeById.get(edge.sourceNodeId);
    const target = nodeById.get(edge.targetNodeId);
    const highlighted = options.selectedNodeId && (edge.sourceNodeId === options.selectedNodeId || edge.targetNodeId === options.selectedNodeId);
    const midX = (source.x + target.x) / 2;
    const midY = (source.y + target.y) / 2;
    return `<g data-edge-id="${escapeHtml(edge.id)}" aria-hidden="true">
      <line class="graph-edge ${highlighted ? "highlighted" : ""}" x1="${source.x}" y1="${source.y}" x2="${target.x}" y2="${target.y}" marker-end="url(#arrow)" />
      ${relevantEdges.length <= 45 ? `<text class="graph-edge-label" x="${midX}" y="${midY - 4}" text-anchor="middle">${escapeHtml(edge.relationType.replaceAll("_", " "))}</text>` : ""}
    </g>`;
  }).join("");

  const nodeMarkup = positioned.map((node, index) => {
    const color = COLORS[node.kind] ?? COLORS.lexeme;
    const selected = node.id === options.selectedNodeId;
    const seeded = seedNodeIds.has(node.id);
    const radius = node.kind === "domain" ? 24 : node.kind === "concept" ? 19 : node.kind === "standard" ? 18 : 15;
    const shape = node.kind === "domain"
      ? `<rect x="${node.x - 31}" y="${node.y - 19}" width="62" height="38" rx="10" fill="${color}" />`
      : `<circle cx="${node.x}" cy="${node.y}" r="${radius}" fill="${color}" />`;
    const seedMarker = seeded
      ? node.kind === "domain"
        ? `<rect class="graph-seed-ring" x="${node.x - 37}" y="${node.y - 25}" width="74" height="50" rx="14" />`
        : `<circle class="graph-seed-ring" cx="${node.x}" cy="${node.y}" r="${radius + 7}" />`
      : "";
    const annotation = options.annotations?.get(node.id);
    const label = accessibleNodeLabel(node, relationsByNode.get(node.id) ?? [], nodeById, selected, seeded) + (annotation ? `; ${annotation}` : "");
    return `<g class="graph-node ${selected ? "selected" : ""} ${seeded ? "seed" : ""}" data-node-id="${escapeHtml(node.id)}" data-node-index="${index}" transform="translate(0 0)" role="button" tabindex="${node.id === initialFocusId ? "0" : "-1"}" aria-label="${escapeHtml(label)}" aria-pressed="${selected ? "true" : "false"}" ${seeded ? 'aria-current="true"' : ""}>
      ${seedMarker}${shape}
      <text x="${node.x}" y="${node.y + radius + 17}" text-anchor="middle" aria-hidden="true">${escapeHtml(truncate(node.canonicalLabel))}</text>
      ${annotation ? `<text class="graph-familiarity-label" x="${node.x}" y="${node.y + radius + 32}" text-anchor="middle" aria-hidden="true">${escapeHtml(truncate(annotation, 34))}</text>` : ""}
      <title>${escapeHtml(label)}</title>
    </g>`;
  }).join("");

  container.innerHTML = `<svg viewBox="0 0 ${width} ${height}" role="group" aria-label="Interactive lexical semantic graph" aria-describedby="graph-keyboard-description">
    <desc id="graph-keyboard-description">Use arrow keys to move between visible nodes, Enter or Space to select, S to make a node the exploration seed, plus and minus to zoom, and zero to fit the graph.</desc>
    <defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#9aa7b8"/></marker></defs>
    <g class="viewport"><g class="edges">${edgeMarkup}</g><g class="nodes">${nodeMarkup}</g></g>
  </svg>`;

  const svg = container.querySelector("svg");
  const viewport = svg.querySelector(".viewport");
  let transform = { x: 0, y: 0, scale: 1 };
  let panning = null;
  let dragging = null;
  let suppressClick = false;

  const applyTransform = () => viewport.setAttribute("transform", `translate(${transform.x} ${transform.y}) scale(${transform.scale})`);
  const point = (event) => {
    const rectangle = svg.getBoundingClientRect();
    return {
      x: (event.clientX - rectangle.left) * (width / rectangle.width),
      y: (event.clientY - rectangle.top) * (height / rectangle.height)
    };
  };
  const nodeElements = () => [...svg.querySelectorAll("[data-node-id]")];
  const focusNodeAt = (index) => {
    const elements = nodeElements();
    if (!elements.length) return;
    const normalizedIndex = (index + elements.length) % elements.length;
    for (const element of elements) element.tabIndex = -1;
    elements[normalizedIndex].tabIndex = 0;
    elements[normalizedIndex].focus();
  };

  svg.addEventListener("wheel", (event) => {
    event.preventDefault();
    const before = point(event);
    const nextScale = Math.max(0.38, Math.min(2.8, transform.scale * (event.deltaY > 0 ? 0.9 : 1.1)));
    const worldX = (before.x - transform.x) / transform.scale;
    const worldY = (before.y - transform.y) / transform.scale;
    transform.x = before.x - worldX * nextScale;
    transform.y = before.y - worldY * nextScale;
    transform.scale = nextScale;
    applyTransform();
  }, { passive: false });

  svg.addEventListener("pointerdown", (event) => {
    const nodeElement = event.target.closest("[data-node-id]");
    svg.setPointerCapture(event.pointerId);
    const start = point(event);
    suppressClick = false;
    if (nodeElement) {
      dragging = { element: nodeElement, start, original: nodeElement.getAttribute("transform") ?? "translate(0 0)", dx: 0, dy: 0 };
    } else {
      panning = { start, originX: transform.x, originY: transform.y };
      svg.classList.add("dragging");
    }
  });

  svg.addEventListener("pointermove", (event) => {
    const current = point(event);
    if (panning) {
      const dx = current.x - panning.start.x;
      const dy = current.y - panning.start.y;
      if (Math.abs(dx) + Math.abs(dy) > 2) suppressClick = true;
      transform.x = panning.originX + dx;
      transform.y = panning.originY + dy;
      applyTransform();
    }
    if (dragging) {
      dragging.dx = (current.x - dragging.start.x) / transform.scale;
      dragging.dy = (current.y - dragging.start.y) / transform.scale;
      if (Math.abs(dragging.dx) + Math.abs(dragging.dy) > 2) suppressClick = true;
      dragging.element.setAttribute("transform", `translate(${dragging.dx} ${dragging.dy})`);
      const nodeId = dragging.element.dataset.nodeId;
      const node = nodeById.get(nodeId);
      for (const line of svg.querySelectorAll("line.graph-edge")) {
        const edgeId = line.closest("[data-edge-id]")?.dataset.edgeId;
        const edge = relevantEdges.find((item) => item.id === edgeId);
        if (!edge) continue;
        if (edge.sourceNodeId === nodeId) {
          line.setAttribute("x1", String(node.x + dragging.dx));
          line.setAttribute("y1", String(node.y + dragging.dy));
        }
        if (edge.targetNodeId === nodeId) {
          line.setAttribute("x2", String(node.x + dragging.dx));
          line.setAttribute("y2", String(node.y + dragging.dy));
        }
      }
    }
  });

  const release = (event) => {
    if (svg.hasPointerCapture(event.pointerId)) svg.releasePointerCapture(event.pointerId);
    panning = null;
    dragging = null;
    svg.classList.remove("dragging");
  };
  svg.addEventListener("pointerup", release);
  svg.addEventListener("pointercancel", release);

  svg.addEventListener("focusin", (event) => {
    const nodeElement = event.target.closest("[data-node-id]");
    if (!nodeElement) return;
    for (const element of nodeElements()) element.tabIndex = element === nodeElement ? 0 : -1;
    options.onFocus?.(nodeElement.dataset.nodeId);
  });
  svg.addEventListener("keydown", (event) => {
    const nodeElement = event.target.closest("[data-node-id]");
    if (!nodeElement) return;
    const index = Number(nodeElement.dataset.nodeIndex ?? 0);
    if (["ArrowRight", "ArrowDown"].includes(event.key)) {
      event.preventDefault();
      focusNodeAt(index + 1);
    } else if (["ArrowLeft", "ArrowUp"].includes(event.key)) {
      event.preventDefault();
      focusNodeAt(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      focusNodeAt(0);
    } else if (event.key === "End") {
      event.preventDefault();
      focusNodeAt(nodeElements().length - 1);
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      options.onSelect?.(nodeElement.dataset.nodeId);
    } else if (event.key.toLocaleLowerCase() === "s") {
      event.preventDefault();
      options.onSeed?.(nodeElement.dataset.nodeId);
    } else if (event.key === "+" || event.key === "=") {
      event.preventDefault();
      transform.scale = Math.min(2.8, transform.scale * 1.2);
      applyTransform();
    } else if (event.key === "-") {
      event.preventDefault();
      transform.scale = Math.max(0.38, transform.scale / 1.2);
      applyTransform();
    } else if (event.key === "0") {
      event.preventDefault();
      transform = { x: 0, y: 0, scale: 1 };
      applyTransform();
    }
  });
  svg.addEventListener("click", (event) => {
    if (suppressClick) return;
    const nodeElement = event.target.closest("[data-node-id]");
    if (nodeElement) options.onSelect?.(nodeElement.dataset.nodeId);
  });
  svg.addEventListener("dblclick", (event) => {
    const nodeElement = event.target.closest("[data-node-id]");
    if (nodeElement) options.onSeed?.(nodeElement.dataset.nodeId);
  });

  return {
    fit() { transform = { x: 0, y: 0, scale: 1 }; applyTransform(); },
    zoomIn() { transform.scale = Math.min(2.8, transform.scale * 1.2); applyTransform(); },
    zoomOut() { transform.scale = Math.max(0.38, transform.scale / 1.2); applyTransform(); },
    focusNode(nodeId) {
      const element = svg.querySelector(`[data-node-id="${CSS.escape(nodeId)}"]`);
      if (!element) return false;
      for (const candidate of nodeElements()) candidate.tabIndex = candidate === element ? 0 : -1;
      element.focus();
      return true;
    }
  };
}
