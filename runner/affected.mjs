// TurboSnap-style story selection: trace files changed by a PR through Storybook's
// preview-stats.json module graph (from `storybook build --stats-json`) to the CSF files
// that import them. Files the graph doesn't contain (the package barrel, deleted modules,
// docs) can't change a rendered story and are ignored, like Chromatic's TurboSnap. A change
// that applies to every story selects every story instead (`reason` explains why).

// Files that change every story or the build itself, regardless of the module graph.
const GLOBAL =
  /^(?:\.storybook\/|src\/(?:tokens|styles)\/|public\/|(?:src\/preset\.ts|src\/index\.css|panda\.config\.ts|postcss\.config\.cjs|package\.json|bun\.lock|vite\.config\.ts|tsconfig(?:\.[^/]+)?\.json)$)/su;

// Rollup's virtual-module prefix and query strings (`?react`, `?inline`) keep the source file.
function sourceName(id) {
  const name = id.startsWith("\0") ? id.slice(1) : id;
  const query = name.indexOf("?");
  return query === -1 ? name : name.slice(0, query);
}

function importerGraph(stats) {
  if (!Array.isArray(stats?.modules)) return undefined;
  const importers = new Map();
  for (const module of stats.modules) {
    if (typeof module?.id !== "string" || !Array.isArray(module.reasons))
      return undefined;
    const name = sourceName(module.id);
    let set = importers.get(name);
    if (!set) importers.set(name, (set = new Set()));
    for (const reason of module.reasons) {
      if (typeof reason?.moduleName !== "string") return undefined;
      const importer = sourceName(reason.moduleName);
      if (importer !== name) set.add(importer);
    }
  }
  return importers;
}

/**
 * @param {{ stats: unknown, entries: Record<string, { type: string, id: string, importPath?: string }>, changed: string[] }} input
 *   `stats`: parsed preview-stats.json (undefined when missing or unparseable); `entries`: the
 *   Storybook index.json entries; `changed`: repository-relative paths changed by the PR.
 * @returns {{ reason: string } | { reason?: undefined, stories: Set<string> }} every story
 *   (with the fail-open reason) or the IDs of stories whose CSF file a change reaches.
 */
export function affectedStories({ stats, entries, changed }) {
  const importers = importerGraph(stats);
  if (!importers) return { reason: "preview-stats.json missing or invalid" };
  for (const file of changed) {
    if (GLOBAL.test(file)) return { reason: `global file changed: ${file}` };
  }

  const csf = new Map();
  for (const entry of Object.values(entries)) {
    if (entry.type !== "story") continue;
    if (typeof entry.importPath !== "string")
      return { reason: `story without an import path: ${entry.id}` };
    const path = sourceName(entry.importPath);
    const ids = csf.get(path) ?? [];
    ids.push(entry.id);
    csf.set(path, ids);
  }

  const seen = new Set();
  const queue = [];
  for (const file of changed) {
    const name = `./${file}`;
    if (importers.has(name)) {
      if (!seen.has(name)) (seen.add(name), queue.push(name));
    }
  }

  const stories = new Set();
  for (let i = 0; i < queue.length; i++) {
    const name = queue[i];
    if (name.startsWith("./.storybook/"))
      return { reason: `change reaches Storybook config: ${name.slice(2)}` };
    for (const id of csf.get(name) ?? []) stories.add(id);
    for (const importer of importers.get(name) ?? []) {
      if (!seen.has(importer)) (seen.add(importer), queue.push(importer));
    }
  }
  return { stories };
}
