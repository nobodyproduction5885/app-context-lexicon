export const ROUTES = Object.freeze({
  dashboard: { title: "Overview" },
  inbox: { title: "Inbox" },
  practice: { title: "Practice", eyebrow: "Learn" },
  progress: { title: "Progress", eyebrow: "Learn" },
  dictionary: { title: "Dictionary" },
  library: { title: "Vocabulary Library" },
  import: { title: "Import Studio" },
  graph: { title: "Graph Explorer" },
  scaffolds: { title: "Scaffolds & Collections" },
  composer: { title: "Infusion Composer" },
  intent: { title: "Intent Composer" },
  review: { title: "Review Queue" },
  packs: { title: "Packs & Data" }
});

export function currentRoute() {
  const route = location.hash.replace(/^#\/?/, "").split(/[?/]/)[0];
  return ROUTES[route] ? route : "dashboard";
}

export function navigate(route) {
  location.hash = `#/${ROUTES[route] ? route : "dashboard"}`;
}
