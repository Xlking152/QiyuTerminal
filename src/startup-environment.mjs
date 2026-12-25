const LOADER_OPTIONS = new Set(['node_options', 'node_path', 'electron_run_as_node']);

/** The bridge keeps its configuration; ambient Node preload hooks do not cross. */
export function startupEnvironment(source = process.env) {
  return Object.fromEntries(Object.entries(source).filter(([name]) => !LOADER_OPTIONS.has(name.toLowerCase())));
}
