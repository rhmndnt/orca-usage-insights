// Antigravity as a source of usage records, built the way OpenCode's is (opencode-source.mjs): the unit is a
// database, here one per conversation. Stat first, read only databases that changed, keep each conversation's
// table across restarts in the source's own cache file. The scanner calls scan() once per run.
// Every data folder (IDE, CLI, each Orca chat home) is its own source with its own status.
import fsp from 'node:fs/promises';
import os from 'node:os';
import { decodeTable, encodeTable } from '../core/table-codec.mjs';
import { NameDict } from '../core/table.mjs';
import { antigravityKey, conversationContext, findAntigravityFolders, loadSqlite, readAntigravityConversation, readAntigravitySummaries } from './antigravity-db.mjs';
import { isTurnedOff, pathFor } from './paths.mjs';

const CACHE_VERSION = 1;
const UNREADABLE = 'Some Antigravity data could not be read';

export function createAntigravitySource({
  platform = process.platform,
  env = process.env,
  home = os.homedir(),
  fs = fsp,
  names = new NameDict(),
  cacheFile = null,
  sqlite = loadSqlite, // `() => Promise<DatabaseSync class>`; tests swap it to count opens or to fail
} = {}) {
  const p = pathFor(platform);
  let dbs = new Map(); // database path -> { key, table, latest }
  let summaryCache = new Map(); // data folder -> { key, rows }: its summaries database, read again only when it changes
  let failures = new Map(); // database path -> { key, message }: a conversation that drifted, not opened again until it changes
  let loaded = false;
  let dirty = false;

  return { scan, flush, reset };

  // `{ sources, folders, files, errors, changed }`. Each data folder that holds conversation databases is one
  // entry in `folders` (see findAntigravityFolders); a machine without any has none.
  // `disabled` is the turned-off list from settings, matched against each folder's own path. A turned-off
  // folder keeps its tables in memory, so turning it on again reads nothing that did not change. `force`
  // (Refresh) reads every conversation again, drifted ones included.
  async function scan({ force = false, disabled = [] } = {}) {
    const out = { sources: [], folders: [], files: 0, errors: 0, changed: false };
    const { folders, problems } = await findAntigravityFolders({ fs, platform, env, home });
    for (const problem of problems) {
      out.errors++;
      out.folders.push(folder({ path: problem.path, state: 'warning', message: `Cannot list Antigravity data (${problem.code})` }));
    }
    // Loaded once a data folder exists, so a machine without Antigravity never opens the cache file.
    if (!loaded && folders.length > 0) {
      loaded = true;
      await loadCache();
    }
    const seen = new Set();
    for (const found of folders) {
      for (const db of found.dbs) seen.add(db.path); // a turned-off folder keeps its tables
      if (isTurnedOff(found.dir, disabled, platform)) {
        out.folders.push(folder({ path: found.dir, source: found.source, state: 'off' }));
        continue;
      }
      await scanFolder(found, out, force);
    }
    // What belongs to a folder or conversation that is gone is dropped, the last folder's included.
    // A folder that could not be listed says nothing about its conversations, so those stay.
    for (const path of [...dbs.keys()]) {
      if (seen.has(path) || problems.some((problem) => path.startsWith(problem.path))) continue;
      dbs.delete(path);
      out.changed = dirty = true;
    }
    for (const path of [...failures.keys()]) if (!seen.has(path)) failures.delete(path);
    for (const dir of [...summaryCache.keys()]) if (!folders.some((found) => found.dir === dir)) summaryCache.delete(dir);
    return out;
  }

  // Reads one data folder's conversations into `out` and adds the folder's own status.
  async function scanFolder(found, out, force) {
    let files = 0;
    let records = 0;
    let latest = -Infinity;
    let state = 'ok';
    const notes = [];
    const warn = (text) => {
      state = 'warning';
      if (!notes.includes(text)) notes.unshift(text);
    };
    const summaries = await summariesOf(found.dir, force);
    for (const db of found.dbs) {
      let key;
      try {
        key = await antigravityKey({ fs, path: db.path });
      } catch {
        out.errors++;
        warn(UNREADABLE);
        continue;
      }
      if (key === null) {
        if (dbs.delete(db.path)) out.changed = dirty = true;
        failures.delete(db.path);
        warn('Antigravity database not found');
        continue;
      }
      const { sessionId, cwd } = conversationContext(db.id, summaries);
      key = cacheKey(key, sessionId, cwd);
      let entry = dbs.get(db.path);
      const drifted = failures.get(db.path);
      if (!force && drifted?.key === key) {
        warn(drifted.message); // known not to read until it changes, so it is not opened again
        continue;
      }
      if (force || !entry || entry.key !== key) {
        const result = await readAntigravityConversation({ fs, path: db.path, id: db.id, key, names, sqlite, sessionId, cwd });
        if (result.status === 'ok') {
          out.changed = true;
          entry = { key, table: result.table, latest: maxMs(result.table) };
          dbs.set(db.path, entry);
          failures.delete(db.path);
          dirty = true;
        } else if (result.status === 'missing') {
          if (dbs.delete(db.path)) out.changed = dirty = true;
          failures.delete(db.path);
          continue;
        } else if (result.status === 'unsupported') {
          warn(result.error);
        } else if (result.status === 'drift') {
          // Its turns were read in a format that no longer holds, so they go, and the failure is remembered.
          if (dbs.delete(db.path)) out.changed = dirty = true;
          failures.set(db.path, { key, message: UNREADABLE });
          warn(UNREADABLE);
          continue;
        } else {
          out.errors++;
          warn(UNREADABLE);
        }
      }
      // On a transient read failure the last good table stays, so usage never flickers out of the totals.
      if (!entry) continue;
      out.sources.push({ id: db.path, table: entry.table });
      files++;
      records += entry.table.length;
      if (entry.latest > latest) latest = entry.latest;
    }
    out.files += files;
    if (found.pbCount > 0) {
      notes.push(`${found.pbCount} older ${found.pbCount === 1 ? 'conversation is' : 'conversations are'} encrypted and can't be read`);
    }
    out.folders.push(folder({
      path: found.dir,
      source: found.source,
      state,
      files,
      records,
      latestRecordAt: latest > -Infinity ? new Date(latest).toISOString() : null,
      message: notes.join(' · ') || null,
      encrypted: found.pbCount,
    }));
  }

  // Parent and workspace folder of every conversation in a data folder. Without a summaries file, or when it
  // cannot be read, every conversation stands alone until the next scan.
  async function summariesOf(dir, force) {
    const path = pathFor(platform).join(dir, 'conversation_summaries.db');
    let key = null;
    try {
      key = await antigravityKey({ fs, path });
    } catch {}
    const known = summaryCache.get(dir);
    if (!force && known && known.key === key) return known.rows;
    if (key === null) {
      summaryCache.set(dir, { key, rows: new Map() });
      return summaryCache.get(dir).rows;
    }
    const result = await readAntigravitySummaries({ path, sqlite });
    if (result.ok) summaryCache.set(dir, { key, rows: result.rows });
    return result.ok ? result.rows : (known?.rows ?? result.rows);
  }

  function reset() {
    if (dbs.size > 0) dirty = true;
    dbs = new Map();
    summaryCache = new Map();
    failures = new Map();
    loaded = true;
  }

  // Writes the tables when something changed since the last write. The scanner calls it with its own save.
  async function flush() {
    if (!cacheFile || !dirty) return;
    dirty = false;
    const out = {};
    for (const [path, e] of dbs) out[path] = { key: e.key, table: encodeTable(e.table) };
    const tmp = `${cacheFile}.${process.pid}.tmp`;
    try {
      await fs.mkdir(p.dirname(cacheFile), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify({ version: CACHE_VERSION, dbs: out }));
      await fs.rename(tmp, cacheFile);
    } catch (error) {
      dirty = true;
      await fs.unlink(tmp).catch(() => {});
      throw error;
    }
  }

  // A database whose stat key still matches its cached one is not opened at all after a restart.
  async function loadCache() {
    if (!cacheFile) return;
    let raw;
    try {
      raw = JSON.parse(await fs.readFile(cacheFile, 'utf8'));
    } catch {
      return;
    }
    if (raw?.version !== CACHE_VERSION || !isObject(raw.dbs)) return;
    for (const [path, e] of Object.entries(raw.dbs)) {
      if (!isObject(e) || typeof e.key !== 'string') continue;
      let table;
      try {
        table = decodeTable(e.table, names);
      } catch {
        continue;
      }
      dbs.set(path, { key: e.key, table, latest: maxMs(table) });
    }
  }
}

function folder({ path, source = 'default', state, files = 0, records = 0, latestRecordAt = null, message = null, encrypted = 0 }) {
  return { path, kind: 'antigravity', source, state, files, records, latestRecordAt, ...(message ? { message } : {}), ...(encrypted > 0 ? { encrypted } : {}) };
}

// A conversation's cached table is good while its stat key and the session and folder it was attributed to
// are the same: those come from the summaries database, not from the conversation's own.
function cacheKey(stat, sessionId, cwd) {
  return JSON.stringify([stat, sessionId, cwd]);
}

function maxMs(table) {
  let max = -Infinity;
  for (let i = 0; i < table.length; i++) if (table.ms[i] > max) max = table.ms[i];
  return max;
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
