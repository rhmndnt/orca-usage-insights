// Database-backed sources: the scanner runs a list of them next to the transcript roots.
// A source is `{ scan({ force, disabled }), flush(), reset() }`. Its scan returns
// `{ sources, folders, files, errors, changed }`: record tables, any number of source statuses (the scan's
// `folders`), the files it read, its error count and whether any table changed. It keeps its own cache file,
// which the scanner flushes with its own save and drops on reset.
import { createAntigravitySource } from './antigravity-source.mjs';
import { createOpencodeSource } from './opencode-source.mjs';

// OpenCode reports exactly one status; the list shape carries it as a one-entry `folders`.
export function opencodeDbSource(options) {
  const source = createOpencodeSource(options);
  return {
    reset: source.reset,
    flush: source.flush,
    async scan(scanOptions) {
      const { folder, ...rest } = await source.scan(scanOptions);
      return { ...rest, folders: [folder] };
    },
  };
}

// Antigravity already reports its folders as a list: the IDE's data folder now, more later.
export function antigravityDbSource(options) {
  return createAntigravitySource(options);
}
