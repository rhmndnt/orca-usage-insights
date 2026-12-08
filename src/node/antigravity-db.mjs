// Antigravity keeps one SQLite database per conversation under `<data folder>/conversations`. This module
// finds them and turns each `gen_metadata` row (one model call, a turn) into a usage record. Local only,
// read-only, and `node:sqlite` is loaded lazily, so an older Node keeps the rest of the plugin working.
// The on-disk format was checked against many real conversations; the field meanings are noted where used.
import os from 'node:os';
import { RecordTable } from '../core/table.mjs';
import { bytesField, numberField, readFields, stringField } from './antigravity-proto.mjs';
import { homeDir, orcaUserData, pathFor } from './paths.mjs';

const MIN_YEAR = 2020;
// Orca's chat folders for Antigravity: `antigravity-chat`, `antigravity-agy-chat`.
const ORCA_CHAT_HOME = /^antigravity(-.+)?-chat$/;
// Orca's folder of terminal Antigravity sessions: `agy-sessions/<session>` is a data folder itself.
const ORCA_TERMINAL_SESSIONS = 'agy-sessions';
const CONVERSATION_DB = /^(.+)\.db$/;
// Older Antigravity versions wrote a conversation as one encrypted `<id>.pb` file. It cannot be read.
const ENCRYPTED_CONVERSATION = /^.+\.pb$/;
// What SQLite says about a file that is not the database this reader expects: the format moved.
const FORMAT_DRIFT = /not a database|no such (table|column)|malformed database schema/i;
// The base model name never carries an effort suffix; this only guards against one appearing.
const EFFORT_SUFFIX = /-(minimal|low|medium|high|xhigh)$/;

// `{ dbs, pbCount }` of one data folder's `conversations` folder (none when it does not exist). Only regular
// `<id>.db` files count: WAL and shared-memory files, `.meta` files and `subagents/` are other things that live
// next to them. The encrypted `.pb` conversations are only counted, so the gap shows.
async function listConversations({ fs, p, dir }) {
  const conversations = p.join(dir, 'conversations');
  let entries;
  try {
    entries = await fs.readdir(conversations, { withFileTypes: true });
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { dbs: [], pbCount: 0 };
    throw error;
  }
  const files = entries.filter((entry) => entry.isFile() || entry.isSymbolicLink());
  const pbCount = files.filter((entry) => ENCRYPTED_CONVERSATION.test(entry.name)).length;
  const dbs = files
    .map((entry) => ({ name: entry.name, id: CONVERSATION_DB.exec(entry.name)?.[1] }))
    .filter((entry) => entry.id !== undefined)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((entry) => ({ path: p.join(conversations, entry.name), id: entry.id }));
  return { dbs, pbCount };
}

// Every Antigravity data folder on this machine that counts as a source: the IDE's and the CLI's under
// `.gemini`, each Orca Antigravity chat home (`antigravity-acp` inside each `antigravity-*-chat` folder of
// Orca's user data), each Orca terminal session (`agy-sessions/<session>` in Orca's user data), and each T3 Code instance's (`.t3/userdata/providers/antigravity/<instance>/antigravity-acp`
// under the home). The one qualification rule lives here: a folder is a source only when its
// `conversations` folder holds at least one conversation database. Folders with only encrypted `.pb`
// conversations (old IDE and backup folders), with none, or that do not exist are not sources.
// `{ folders: [{ dir, source, dbs, pbCount }], problems: [{ path, code }] }`; `problems` are folders
// that exist but could not be listed.
export async function findAntigravityFolders({ fs, platform = process.platform, env = process.env, home = os.homedir() } = {}) {
  const p = pathFor(platform);
  const gemini = p.join(homeDir({ platform, env, home }), '.gemini');
  const candidates = [
    { dir: p.join(gemini, 'antigravity'), source: 'default' },
    { dir: p.join(gemini, 'antigravity-cli'), source: 'default' },
  ];
  const problems = [];
  const userData = orcaUserData({ platform, env, home });
  try {
    const entries = await fs.readdir(userData, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!(entry.isDirectory() || entry.isSymbolicLink()) || !ORCA_CHAT_HOME.test(entry.name)) continue;
      candidates.push({ dir: p.join(userData, entry.name, 'antigravity-acp'), source: 'orca' });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') problems.push({ path: userData, code: error?.code ?? 'error' });
  }
  // Orca runs Antigravity in a terminal (`agy`) with a data folder of its own per session.
  const agySessions = p.join(userData, ORCA_TERMINAL_SESSIONS);
  try {
    const entries = await fs.readdir(agySessions, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!(entry.isDirectory() || entry.isSymbolicLink())) continue;
      candidates.push({ dir: p.join(agySessions, entry.name), source: 'orca' });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') problems.push({ path: agySessions, code: error?.code ?? 'error' });
  }
  // T3 Code runs Antigravity with a data folder of its own per T3 Code instance.
  const t3 = p.join(homeDir({ platform, env, home }), '.t3', 'userdata', 'providers', 'antigravity');
  try {
    const entries = await fs.readdir(t3, { withFileTypes: true });
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!(entry.isDirectory() || entry.isSymbolicLink())) continue;
      candidates.push({ dir: p.join(t3, entry.name, 'antigravity-acp'), source: 't3' });
    }
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') problems.push({ path: t3, code: error?.code ?? 'error' });
  }
  const folders = [];
  for (const { dir, source } of candidates) {
    try {
      const found = await listConversations({ fs, p, dir });
      if (found.dbs.length > 0) folders.push({ dir, source, ...found });
    } catch (error) {
      problems.push({ path: dir, code: error?.code ?? 'error' });
    }
  }
  return { folders, problems };
}

// Stat key for a conversation database plus its WAL file, which can hold the newest turns. Null when the
// database is missing. The shared-memory file is coordination state, not data.
export async function antigravityKey({ fs, path }) {
  const parts = [];
  for (const suffix of ['', '-wal']) {
    try {
      const st = await fs.stat(path + suffix);
      parts.push(`${st.mtimeMs}:${st.size}`);
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        if (suffix === '') return null;
        parts.push('');
      } else {
        throw error;
      }
    }
  }
  return parts.join('|');
}

export async function loadSqlite() {
  return (await import('node:sqlite')).DatabaseSync;
}

// The data folder's `conversation_summaries.db` is the only place that knows a conversation's parent and its
// workspace folders. `{ ok, rows }`, rows being conversation id -> `{ parent, cwd }`: `parent` is '' for a
// top-level conversation, `cwd` is the first workspace folder as a path ('' when there is none). Not ok when
// the database cannot be read, so the caller asks again next scan instead of remembering an empty answer.
export async function readAntigravitySummaries({ path, sqlite = loadSqlite } = {}) {
  const rows = new Map();
  let db;
  try {
    const DatabaseSync = await sqlite();
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    for (const row of db.prepare('SELECT conversation_id, workspace_uris, parent_conversation_id FROM conversation_summaries').all()) {
      rows.set(row.conversation_id, { parent: row.parent_conversation_id || '', cwd: firstWorkspacePath(row.workspace_uris) });
    }
    return { ok: true, rows };
  } catch {
    return { ok: false, rows };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

// `{ sessionId, cwd }` of a conversation. A subagent's turns count under the top-level conversation, found by
// walking the parents up; a conversation the summaries do not list is its own session and has no folder.
export function conversationContext(id, summaries) {
  const own = summaries.get(id);
  let sessionId = id;
  const seen = new Set([id]);
  for (let parent = own?.parent; parent && !seen.has(parent); parent = summaries.get(parent)?.parent) {
    seen.add(parent);
    sessionId = parent;
  }
  return { sessionId, cwd: own?.cwd ?? '' };
}

// `workspace_uris` is a JSON array of percent-encoded `file://` URIs; the IDE sometimes writes '' instead of
// `[]`. The first entry is the main folder. '' when there is no usable one.
function firstWorkspacePath(text) {
  let uris;
  try {
    uris = JSON.parse(text);
  } catch {
    return '';
  }
  const first = Array.isArray(uris) ? uris[0] : undefined;
  if (typeof first !== 'string') return '';
  let url;
  try {
    url = new URL(first);
  } catch {
    return '';
  }
  if (url.protocol !== 'file:') return '';
  let path;
  try {
    path = decodeURIComponent(url.pathname);
  } catch {
    return '';
  }
  return /^\/[A-Za-z]:/.test(path) ? path.slice(1).replaceAll('/', '\\') : path;
}

// Last path segment; splits on both separators so a Windows folder parses on any OS.
function lastSegment(path) {
  return path.split(/[\\/]+/).filter(Boolean).pop() ?? '';
}

// Reads one conversation into a table of turns. `status` is 'ok', 'missing' (no database), 'unsupported'
// (no `node:sqlite`), 'drift' (the file is not in the format this reader knows: no such tables, or a usage blob
// that does not decode, so the conversation is left out) or 'error'. A 0-byte database has no tables yet and is
// an empty conversation, not drift. Whole-conversation reads: a conversation is small next to a transcript.
export async function readAntigravityConversation({ fs, path, id, key, names, sqlite = loadSqlite, sessionId = id, cwd = '' } = {}) {
  key ??= await antigravityKey({ fs, path });
  if (key === null) return { status: 'missing', key };
  let DatabaseSync;
  try {
    DatabaseSync = await sqlite();
  } catch {
    return { status: 'unsupported', key, error: 'node:sqlite is not available (Node 22.5 or newer is needed)' };
  }
  let db;
  try {
    if ((await fs.stat(path)).size === 0) return { status: 'ok', key, table: new RecordTable(0, names) };
    db = new DatabaseSync(path, { readOnly: true });
    db.exec('PRAGMA busy_timeout = 2000');
    const table = new RecordTable(0, names);
    const stepAt = db.prepare('SELECT metadata FROM steps WHERE idx = ?');
    for (const row of db.prepare('SELECT idx, data FROM gen_metadata ORDER BY idx').all()) {
      let turn;
      try {
        turn = decodeTurn(row.data);
      } catch (error) {
        return { status: 'drift', key, error: `usage blob did not decode: ${error?.message ?? error}` };
      }
      if (turn === null) continue;
      const step = stepAt.get(turn.stepIndex + 1);
      const ms = step ? stepTimeMs(step.metadata) : null;
      if (!plausible(ms)) continue;
      table.push(`antigravity:${id}:${row.idx}`, ms, 'antigravity', turn.model, lastSegment(cwd), sessionId, cwd, 'local', turn.input, turn.output, turn.cacheRead, 0, 0);
    }
    return { status: 'ok', key, table };
  } catch (error) {
    const reason = String(error?.message ?? error);
    return { status: FORMAT_DRIFT.test(reason) ? 'drift' : 'error', key, error: reason };
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

// One gen_metadata blob: G.1 = M, M.4 = usage, M.19 = base model name, M.20 = key/value pairs.
// Usage: 2 = input NET of cache, 3 = output INCLUDING thinking (9 is the thinking share of it, so it is not
// added again), 5 = cache read. A count left out is zero. Null for a call that has no tokens yet, or no
// step to take a time from. A blob without the G.1 wrapper or the usage message is not this format, which
// throws: every call in the real conversations has both, a call in progress only has them empty.
export function decodeTurn(blob) {
  const message = bytesField(readFields(blob), 1);
  if (message === undefined) throw new Error('no G.1 message');
  const fields = readFields(message);
  const usageBytes = bytesField(fields, 4);
  if (usageBytes === undefined) throw new Error('no usage message (M.4)');
  const usage = readFields(usageBytes);
  const input = numberField(usage, 2);
  const output = numberField(usage, 3);
  const cacheRead = numberField(usage, 5);
  if (input + output + cacheRead === 0) return null;
  const stepIndex = lastStepIndex(fields);
  if (stepIndex === null) return null;
  const model = (stringField(fields, 19) ?? '').replace(EFFORT_SUFFIX, '');
  return { model: model || 'unknown', input, output, cacheRead, stepIndex };
}

// `last_step_index` in the key/value list names the step the call belongs to, one before its row in `steps`.
function lastStepIndex(fields) {
  for (const f of fields) {
    if (f.field !== 20 || f.wire !== 2) continue;
    const pair = readFields(f.value);
    if (stringField(pair, 1) !== 'last_step_index') continue;
    const value = Number(stringField(pair, 2));
    return Number.isInteger(value) && value >= 0 ? value : null;
  }
  return null;
}

// A step's metadata field 1 is its creation time, a protobuf Timestamp { 1: seconds, 2: nanos }.
function stepTimeMs(metadata) {
  const stamp = metadata ? bytesField(readFields(metadata), 1) : undefined;
  if (stamp === undefined) return null;
  const fields = readFields(stamp);
  return numberField(fields, 1) * 1000 + Math.floor(numberField(fields, 2) / 1e6);
}

function plausible(ms) {
  const floor = Date.UTC(MIN_YEAR, 0, 1);
  const ceiling = Date.UTC(new Date().getUTCFullYear() + 2, 0, 1);
  return Number.isFinite(ms) && ms >= floor && ms < ceiling;
}
