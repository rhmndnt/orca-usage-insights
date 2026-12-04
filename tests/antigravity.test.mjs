import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { providerLabel } from '../src/core/provider-names.mjs';
import { buildExplainPrompt } from '../src/core/breakdown/explain.mjs';
import { PROVIDER_COLORS, providerColor } from '../src/panel/charts.mjs';
import { createAntigravitySource } from '../src/node/antigravity-source.mjs';
import { createScanner } from '../src/node/scan.mjs';
import { inScope } from '../src/core/filters.mjs';

let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {}
const sqliteTest = DatabaseSync
  ? test
  : (name, fn) => test(name, { skip: 'node:sqlite unavailable' }, fn);

// Hand-encoded protobuf, as the Antigravity IDE writes it: tag = (field << 3) | wire type.
const varint = (n) => {
  const out = [];
  let v = BigInt(n);
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
};
const tag = (field, wire) => varint((field << 3) | wire);
const num = (field, value) => Buffer.concat([tag(field, 0), varint(value)]);
const len = (field, payload) => {
  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  return Buffer.concat([tag(field, 2), varint(buf.length), buf]);
};
const pair = (key, value) => len(20, Buffer.concat([len(1, key), len(2, value)]));

// A gen_metadata blob: G.1 = M, M.4 = usage, M.19 = base model, M.20 = key/value pairs.
function genBlob({ stepIndex, model = 'gemini-4-carbon', input, output, cacheRead, thinking, response, extra = [] }) {
  const usage = Buffer.concat([
    ...(input === undefined ? [] : [num(2, input)]),
    ...(output === undefined ? [] : [num(3, output)]),
    ...(cacheRead === undefined ? [] : [num(5, cacheRead)]),
    ...(thinking === undefined ? [] : [num(9, thinking)]),
    ...(response === undefined ? [] : [num(10, response)]),
  ]);
  const message = Buffer.concat([
    len(4, usage),
    ...(model === null ? [] : [len(19, model)]),
    ...(stepIndex === undefined ? [] : [pair('last_step_index', String(stepIndex))]),
    ...extra,
  ]);
  return len(1, message);
}

// A step's metadata: field 1 = creation timestamp { 1: seconds, 2: nanos }.
const stepMetadata = (ms) => len(1, Buffer.concat([num(1, Math.floor(ms / 1000)), num(2, (ms % 1000) * 1_000_000)]));

function createConversation(file, { turns = [], steps = [] } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
    CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob);
  `);
  turns.forEach((data, idx) => db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(idx, data));
  for (const step of steps) db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)').run(step.idx, stepMetadata(step.ms));
  db.close();
}

const T0 = Date.UTC(2026, 10, 20, 9, 30, 0, 250);
const ID = '11111111-2222-3333-4444-555555555555';

async function temp(t) {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'usage-antigravity-')));
  t.after(() => fsp.rm(base, { recursive: true, force: true }));
  return base;
}

async function ideFolder(base) {
  const dir = path.join(base, '.gemini', 'antigravity');
  await fsp.mkdir(path.join(dir, 'conversations'), { recursive: true });
  return dir;
}

// Isolated HOME and Orca user data: the real ~/.gemini is never read.
const scannerFor = (base, options = {}) =>
  createScanner({ home: base, env: { HOME: base, ORCA_USER_DATA_PATH: path.join(base, 'orca') }, threads: 0, ...options });

sqliteTest('the IDE folder yields one turn per generation row at its step time, with the base model', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  createConversation(path.join(dir, 'conversations', `${ID}.db`), {
    turns: [genBlob({ stepIndex: 4, input: 100, output: 40, cacheRead: 500, thinking: 28, response: 12 })],
    steps: [{ idx: 5, ms: T0 }],
  });

  const result = await scannerFor(base).scan();
  const [record, ...rest] = result.records.toRecords();
  assert.equal(rest.length, 0);
  assert.equal(record.provider, 'antigravity');
  assert.equal(record.model, 'gemini-4-carbon');
  assert.equal(record.ts, new Date(T0).toISOString());
  assert.equal(record.input, 100);
  assert.equal(record.output, 40, 'field 3 already holds the thinking tokens');
  assert.equal(record.cacheRead, 500);
  assert.equal(record.cacheWrite, 0);
  assert.equal(record.sessionId, ID);
  assert.equal(record.project, '');
});

sqliteTest('the effort suffix is dropped, zero-token and in-progress calls are skipped, every other call counts', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  createConversation(path.join(dir, 'conversations', `${ID}.db`), {
    turns: [
      genBlob({ stepIndex: 0, model: 'gemini-4-carbon-high', input: 10, output: 5 }),
      genBlob({ stepIndex: 1, model: 'gemini-4-carbon-xhigh', input: 20, output: 6, cacheRead: 7 }),
      genBlob({ stepIndex: 2, model: null }), // in progress: no tokens yet
      genBlob({ stepIndex: 3, input: 0, output: 0 }),
      genBlob({ stepIndex: 9, input: 1, output: 1 }), // no step to take a time from
      genBlob({ stepIndex: 4, model: 'gemini-3.8-flash', input: 30, cacheRead: 0, output: 8 }),
    ],
    steps: [
      { idx: 1, ms: T0 },
      { idx: 2, ms: T0 + 1000 },
      { idx: 5, ms: T0 + 5000 },
    ],
  });

  const records = (await scannerFor(base).scan()).records.toRecords();
  assert.deepEqual(
    records.map((r) => [r.model, r.input, r.output, r.cacheRead]),
    [['gemini-4-carbon', 10, 5, 0], ['gemini-4-carbon', 20, 6, 7], ['gemini-3.8-flash', 30, 8, 0]],
  );
});

sqliteTest('the IDE folder is one source that can be turned off and on again', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  createConversation(path.join(dir, 'conversations', `${ID}.db`), {
    turns: [genBlob({ stepIndex: 0, input: 10, output: 5 })],
    steps: [{ idx: 1, ms: T0 }],
  });
  await fsp.writeFile(path.join(dir, 'conversations', `${ID}.db-wal`), '');
  await fsp.writeFile(path.join(dir, 'conversations', `${ID}.meta`), '{}');
  await fsp.writeFile(path.join(dir, 'conversations', 'aaaaaaaa-0000-0000-0000-000000000000.pb'), 'x');
  await fsp.mkdir(path.join(dir, 'conversations', 'subagents'));

  const scanner = scannerFor(base);
  const first = await scanner.scan();
  const folders = first.folders.filter((f) => f.kind === 'antigravity');
  assert.equal(folders.length, 1);
  assert.deepEqual(
    { path: folders[0].path, state: folders[0].state, files: folders[0].files, records: folders[0].records, latest: folders[0].latestRecordAt },
    { path: dir, state: 'ok', files: 1, records: 1, latest: new Date(T0).toISOString() },
  );

  scanner.setExtraRoots({ disabled: [dir] });
  const off = await scanner.scan({ force: true });
  assert.equal(off.records.length, 0);
  assert.equal(off.folders.find((f) => f.kind === 'antigravity').state, 'off');

  scanner.setExtraRoots({ disabled: [] });
  assert.equal((await scanner.scan({ force: true })).records.length, 1);
});

sqliteTest('a machine without an Antigravity folder has no Antigravity source and no errors', async (t) => {
  const base = await temp(t);
  const result = await scannerFor(base).scan();
  assert.equal(result.folders.some((f) => f.kind === 'antigravity'), false);
  assert.equal(result.errors, 0);
});

test('without node:sqlite the source is unsupported and the rest of the scan works', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  await fsp.writeFile(path.join(dir, 'conversations', `${ID}.db`), 'not read');

  const source = createAntigravitySource({
    home: base,
    env: { HOME: base },
    sqlite: async () => {
      throw new Error('no node:sqlite');
    },
  });
  const run = await source.scan();
  assert.equal(run.errors, 0);
  assert.equal(run.sources.length, 0);
  assert.equal(run.folders[0].state, 'warning');
  assert.match(run.folders[0].message, /node:sqlite is not available/);
});

sqliteTest('a rescan with no Antigravity changes opens no conversation database', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  const file = path.join(dir, 'conversations', `${ID}.db`);
  createConversation(file, {
    turns: [genBlob({ stepIndex: 0, input: 10, output: 5 })],
    steps: [{ idx: 1, ms: T0 }],
  });

  let opens = 0;
  const source = createAntigravitySource({
    home: base,
    env: { HOME: base },
    sqlite: async () =>
      class extends DatabaseSync {
        constructor(...args) {
          super(...args);
          opens++;
        }
      },
  });
  const first = await source.scan();
  assert.equal(first.changed, true);
  assert.equal(first.sources[0].table.length, 1);
  assert.equal(opens, 1);

  const second = await source.scan();
  assert.equal(second.changed, false);
  assert.equal(opens, 1, 'the unchanged conversation was not opened again');
  assert.equal(second.sources[0].table, first.sources[0].table);

  // A new turn lands in the WAL: its stat changes, so only then is the conversation read again.
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (1, ?)').run(genBlob({ stepIndex: 1, input: 1, output: 1 }));
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (2, 15, 3, ?)').run(stepMetadata(T0 + 1000));
  db.close();
  await fsp.utimes(file, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));
  const third = await source.scan();
  assert.equal(third.changed, true);
  assert.equal(opens, 2);
  assert.equal(third.sources[0].table.length, 2);
});

sqliteTest('turns read once come back from the cache file after a restart without opening the database', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  createConversation(path.join(dir, 'conversations', `${ID}.db`), {
    turns: [genBlob({ stepIndex: 0, input: 10, output: 5 })],
    steps: [{ idx: 1, ms: T0 }],
  });
  const cacheFile = path.join(base, 'cache', 'antigravity-cache-v1.json');

  const first = createAntigravitySource({ home: base, env: { HOME: base }, cacheFile });
  await first.scan();
  await first.flush();

  const second = createAntigravitySource({
    home: base,
    env: { HOME: base },
    cacheFile,
    sqlite: async () => {
      throw new Error('must not be needed');
    },
  });
  const run = await second.scan();
  assert.equal(run.folders[0].state, 'ok');
  assert.equal(run.sources[0].table.length, 1);
});

test('Antigravity has its own name and chart colour, and Explain prompts use the name', () => {
  assert.equal(providerLabel('antigravity'), 'Antigravity');
  assert.ok(PROVIDER_COLORS.antigravity);
  assert.equal(new Set(Object.values(PROVIDER_COLORS)).size, Object.keys(PROVIDER_COLORS).length, 'no two providers share a colour');
  assert.equal(providerColor('antigravity'), PROVIDER_COLORS.antigravity);
  const finding = { kind: 'cache-expired', usd: 1, facts: { sessions: 1 }, where: { project: 'p' }, evidence: [] };
  const { prompt } = buildExplainPrompt(finding, { harnessLabel: providerLabel('antigravity') });
  assert.match(prompt, /my Antigravity sessions/);
});

const ID2 = '66666666-7777-8888-9999-000000000000';
const ID3 = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';

function goodConversation(dir, id, input = 10) {
  createConversation(path.join(dir, 'conversations', `${id}.db`), {
    turns: [genBlob({ stepIndex: 0, input, output: 5 })],
    steps: [{ idx: 1, ms: T0 }],
  });
}

const antigravityFolder = (result) => result.folders.find((f) => f.kind === 'antigravity');

sqliteTest('encrypted .pb conversations are counted on the source status and add no turns', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  goodConversation(dir, ID);
  await fsp.writeFile(path.join(dir, 'conversations', `${ID2}.pb`), 'encrypted');
  await fsp.writeFile(path.join(dir, 'conversations', `${ID3}.pb`), 'encrypted');
  await fsp.mkdir(path.join(dir, 'conversations', 'folder.pb'));

  const result = await scannerFor(base).scan();
  assert.deepEqual(result.records.toRecords().map((r) => r.input), [10]);
  const folder = antigravityFolder(result);
  assert.equal(folder.state, 'ok');
  assert.match(folder.message, /2 .*encrypted.*can't be read/);
  assert.equal(result.errors, 0);
});

// The IDE's `conversation_summaries.db` sits in the data folder, next to `conversations/`.
function createSummaries(file, rows) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE conversation_summaries(conversation_id text PRIMARY KEY, workspace_uris text NOT NULL, last_modified_time text NOT NULL DEFAULT '', last_user_input_time text NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '', nesting_depth integer NOT NULL DEFAULT 0)`);
  for (const row of rows) {
    const uris = typeof row.uris === 'string' ? row.uris : JSON.stringify(row.uris ?? []);
    db.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?)').run(row.id, uris, row.parent ?? '', row.depth ?? 0);
  }
  db.close();
}

const ROOT = 'aaaaaaaa-0000-0000-0000-000000000001';
const CHILD = 'bbbbbbbb-0000-0000-0000-000000000002';
const GRANDCHILD = 'cccccccc-0000-0000-0000-000000000003';

async function addConversation(dir, id, ms = T0) {
  createConversation(path.join(dir, 'conversations', `${id}.db`), {
    turns: [genBlob({ stepIndex: 0, input: 10, output: 5 })],
    steps: [{ idx: 1, ms }],
  });
}

const byId = (records) => Object.fromEntries(records.map((r) => [r.key.split(':')[1], r]));

sqliteTest('turns of nested conversations carry the top-level conversation as their session', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  for (const id of [ROOT, CHILD, GRANDCHILD]) await addConversation(dir, id);
  createSummaries(path.join(dir, 'conversation_summaries.db'), [
    { id: ROOT, uris: ['file:///work/app'] },
    { id: CHILD, uris: ['file:///work/app'], parent: ROOT, depth: 1 },
    { id: GRANDCHILD, uris: ['file:///work/app'], parent: CHILD, depth: 2 },
  ]);

  const records = byId((await scannerFor(base).scan()).records.toRecords());
  assert.equal(records[ROOT].sessionId, ROOT);
  assert.equal(records[CHILD].sessionId, ROOT);
  assert.equal(records[GRANDCHILD].sessionId, ROOT);
});

sqliteTest('a conversation missing from the summaries is its own session, with or without a summaries file', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  await addConversation(dir, ROOT);
  await addConversation(dir, CHILD);
  createSummaries(path.join(dir, 'conversation_summaries.db'), [{ id: ROOT, uris: ['file:///work/app'] }]);
  const records = byId((await scannerFor(base).scan()).records.toRecords());
  assert.equal(records[CHILD].sessionId, CHILD);
  assert.equal(records[CHILD].project, '');
  assert.equal(records[CHILD].cwd, '');
});

sqliteTest('a conversation with several workspace folders belongs to the first, and its project is that folder name', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  await addConversation(dir, ROOT);
  createSummaries(path.join(dir, 'conversation_summaries.db'), [
    { id: ROOT, uris: ['file:///Users/me/Code/My%20App', 'file:///Users/me/Code/other'] },
  ]);
  const [record] = (await scannerFor(base).scan()).records.toRecords();
  assert.equal(record.cwd, '/Users/me/Code/My App');
  assert.equal(record.project, 'My App');
});

sqliteTest('a conversation with no workspace folder has no project and no working folder', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  for (const id of [ROOT, CHILD, GRANDCHILD]) await addConversation(dir, id);
  createSummaries(path.join(dir, 'conversation_summaries.db'), [
    { id: ROOT, uris: '' }, // the IDE writes an empty string, not `[]`, for some rows
    { id: CHILD, uris: [] },
    { id: GRANDCHILD, uris: 'not json' },
  ]);
  const records = byId((await scannerFor(base).scan()).records.toRecords());
  for (const id of [ROOT, CHILD, GRANDCHILD]) {
    assert.equal(records[id].project, '');
    assert.equal(records[id].cwd, '');
    assert.equal(records[id].sessionId, id);
  }
});

sqliteTest('Worktrees only keeps Antigravity turns whose first workspace folder is an Orca worktree', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  await addConversation(dir, ROOT);
  await addConversation(dir, CHILD);
  createSummaries(path.join(dir, 'conversation_summaries.db'), [
    { id: ROOT, uris: ['file:///orca/worktrees/feature', 'file:///elsewhere'] },
    { id: CHILD, uris: ['file:///elsewhere', 'file:///orca/worktrees/feature'] },
  ]);
  const records = (await scannerFor(base).scan()).records.toRecords();
  const scope = { roots: ['/orca/worktrees/feature'] };
  assert.deepEqual(records.filter((r) => inScope(r.cwd, scope)).map((r) => r.sessionId), [ROOT]);
});

sqliteTest('a summaries change re-attributes the turns of a conversation that did not change', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  await addConversation(dir, CHILD);
  const source = createAntigravitySource({ home: base, env: { HOME: base } });
  assert.equal((await source.scan()).sources[0].table.toRecords()[0].sessionId, CHILD);
  createSummaries(path.join(dir, 'conversation_summaries.db'), [
    { id: ROOT, uris: ['file:///work/app'] },
    { id: CHILD, uris: ['file:///work/app'], parent: ROOT, depth: 1 },
  ]);
  const [record] = (await source.scan()).sources[0].table.toRecords();
  assert.equal(record.sessionId, ROOT);
  assert.equal(record.project, 'app');
});

sqliteTest('one encrypted conversation is worded in the singular, and none adds no message', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  goodConversation(dir, ID);
  assert.equal(antigravityFolder(await scannerFor(base).scan()).message, undefined);
  await fsp.writeFile(path.join(dir, 'conversations', `${ID2}.pb`), 'encrypted');
  assert.match(antigravityFolder(await scannerFor(base).scan()).message, /^1 .*conversation is encrypted/);
});

sqliteTest('a database without the expected tables is skipped with a warning and the others still count', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  goodConversation(dir, ID);
  const odd = new DatabaseSync(path.join(dir, 'conversations', `${ID2}.db`));
  odd.exec('CREATE TABLE something_else (a integer); INSERT INTO something_else VALUES (1)');
  odd.close();
  goodConversation(dir, ID3, 20);

  const result = await scannerFor(base).scan();
  assert.deepEqual(result.records.toRecords().map((r) => r.input).sort((a, b) => a - b), [10, 20]);
  const folder = antigravityFolder(result);
  assert.equal(folder.state, 'warning');
  assert.equal(folder.message, 'Some Antigravity data could not be read');
  assert.equal(result.errors, 0);
});

sqliteTest('a file that is not a database is skipped with a warning', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  goodConversation(dir, ID);
  await fsp.writeFile(path.join(dir, 'conversations', `${ID2}.db`), 'this is not a sqlite database at all, just text');

  const result = await scannerFor(base).scan();
  assert.equal(result.records.length, 1);
  assert.equal(antigravityFolder(result).state, 'warning');
  assert.equal(result.errors, 0);
});

sqliteTest('an empty database file is an empty conversation, with no warning and no turns', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  goodConversation(dir, ID);
  await fsp.writeFile(path.join(dir, 'conversations', `${ID2}.db`), '');

  const result = await scannerFor(base).scan();
  assert.equal(result.records.length, 1);
  const folder = antigravityFolder(result);
  assert.equal(folder.state, 'ok');
  assert.equal(folder.message, undefined);
});

sqliteTest('a usage blob that does not decode skips that conversation with a warning and the others still count', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  goodConversation(dir, ID);
  createConversation(path.join(dir, 'conversations', `${ID2}.db`), {
    turns: [genBlob({ stepIndex: 0, input: 99, output: 5 }), Buffer.from([0x0a, 0xff])],
    steps: [{ idx: 1, ms: T0 }],
  });
  goodConversation(dir, ID3, 20);

  const result = await scannerFor(base).scan();
  assert.deepEqual(result.records.toRecords().map((r) => r.input).sort((a, b) => a - b), [10, 20]);
  const folder = antigravityFolder(result);
  assert.equal(folder.state, 'warning');
  assert.equal(folder.message, 'Some Antigravity data could not be read');
  assert.equal(result.errors, 0);
});

sqliteTest('the warning and the encrypted count show together, and a repaired conversation clears the warning', async (t) => {
  const base = await temp(t);
  const dir = await ideFolder(base);
  goodConversation(dir, ID);
  await fsp.writeFile(path.join(dir, 'conversations', `${ID3}.pb`), 'encrypted');
  const file = path.join(dir, 'conversations', `${ID2}.db`);
  createConversation(file, { turns: [Buffer.from([0x0a, 0xff])] });

  const scanner = scannerFor(base);
  const folder = antigravityFolder(await scanner.scan());
  assert.equal(folder.state, 'warning');
  assert.match(folder.message, /^Some Antigravity data could not be read/);
  assert.match(folder.message, /1 .*conversation is encrypted/);

  await fsp.rm(file);
  assert.equal(antigravityFolder(await scanner.scan({ force: true })).state, 'ok');
});

// Scanner-seam cache tests: a "restart" is a new scanner over the same cache folder. `fs.stat` can be pinned per path
// so a database can be rewritten (or ruined) without its stat key moving.
const ID_B = '99999999-8888-7777-6666-555555555555';

function cachedScanner(base, { pinned = new Map(), reads = [] } = {}) {
  const fs = {
    ...fsp,
    stat: async (file) => (pinned.has(file) ? pinned.get(file) : fsp.stat(file)),
    readFile: async (file, ...rest) => {
      reads.push(file);
      return fsp.readFile(file, ...rest);
    },
  };
  return scannerFor(base, { fs, cacheFile: path.join(base, 'cache', 'usage.json') });
}

// One scan by a fresh scanner, saved before returning so no save timer outlives the test.
async function restartAndScan(base, options) {
  const scanner = cachedScanner(base, options);
  const result = await scanner.scan();
  await scanner.flush();
  return result;
}

const antigravityCachePath =(base) => path.join(base, 'cache', 'antigravity-cache-v1.json');

async function twoConversations(base) {
  const dir = await ideFolder(base);
  const a = path.join(dir, 'conversations', `${ID}.db`);
  const b = path.join(dir, 'conversations', `${ID_B}.db`);
  createConversation(a, { turns: [genBlob({ stepIndex: 0, input: 10, output: 5 })], steps: [{ idx: 1, ms: T0 }] });
  createConversation(b, { turns: [genBlob({ stepIndex: 0, input: 20, output: 5 })], steps: [{ idx: 1, ms: T0 + 1000 }] });
  return { dir, a, b };
}

function addTurn(file, { input }) {
  const db = new DatabaseSync(file);
  db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (1, ?)').run(genBlob({ stepIndex: 1, input, output: 1 }));
  db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (2, 15, 3, ?)').run(stepMetadata(T0 + 2000));
  db.close();
}

const inputs = (result) => result.records.toRecords().map((r) => r.input).sort((x, y) => x - y);
const later = (file) => fsp.utimes(file, new Date(Date.now() + 5_000), new Date(Date.now() + 5_000));

sqliteTest('after a restart an unchanged conversation is not opened and a changed one is read again', async (t) => {
  const base = await temp(t);
  const { a, b } = await twoConversations(base);
  const pinned = new Map([[a, { mtimeMs: 1, size: 1 }]]);

  const first = cachedScanner(base, { pinned });
  assert.deepEqual(inputs(await first.scan()), [10, 20]);
  await first.flush();

  await fsp.writeFile(a, 'not a database'); // unreadable from here on: only the cache can answer for it
  addTurn(b, { input: 7 });
  await later(b);

  const second = await restartAndScan(base, { pinned });
  assert.equal(second.errors, 0, 'the unchanged conversation was never opened');
  assert.deepEqual(inputs(second), [7, 10, 20]);
});

sqliteTest('a conversation whose WAL changed is read again even when its database file did not', async (t) => {
  const base = await temp(t);
  const { a } = await twoConversations(base);
  const pinned = new Map([[a, { mtimeMs: 1, size: 1 }], [`${a}-wal`, { mtimeMs: 2, size: 0 }]]);

  const first = cachedScanner(base, { pinned });
  assert.deepEqual(inputs(await first.scan()), [10, 20]);
  await first.flush();

  addTurn(a, { input: 7 });
  const unchanged = await restartAndScan(base, { pinned });
  assert.deepEqual(inputs(unchanged), [10, 20], 'same stats: still answered from the cache');

  pinned.set(`${a}-wal`, { mtimeMs: 3, size: 4096 });
  const changed = await restartAndScan(base, { pinned });
  assert.deepEqual(inputs(changed), [7, 10, 20]);
});

sqliteTest('a conversation deleted while Orca was closed drops its turns, and stays gone on the next restart', async (t) => {
  const base = await temp(t);
  const { b } = await twoConversations(base);

  const first = cachedScanner(base);
  assert.deepEqual(inputs(await first.scan()), [10, 20]);
  await first.flush();

  await fsp.rm(b);
  const second = cachedScanner(base);
  assert.deepEqual(inputs(await second.scan()), [10]);
  await second.flush();

  assert.deepEqual(inputs(await restartAndScan(base)), [10]);
});

sqliteTest('turning the folder off and on again reads only the conversations that changed meanwhile', async (t) => {
  const base = await temp(t);
  const { dir, a, b } = await twoConversations(base);
  const pinned = new Map([[a, { mtimeMs: 1, size: 1 }]]);

  const scanner = cachedScanner(base, { pinned });
  assert.deepEqual(inputs(await scanner.scan()), [10, 20]);

  scanner.setExtraRoots({ disabled: [dir] });
  assert.equal((await scanner.scan({ force: true })).records.length, 0);

  await fsp.writeFile(a, 'not a database');
  addTurn(b, { input: 7 });
  await later(b);

  scanner.setExtraRoots({ disabled: [] });
  const on = await scanner.scan({ force: true });
  assert.equal(on.errors, 0, 'the unchanged conversation was not opened');
  assert.deepEqual(inputs(on), [7, 10, 20]);
  await scanner.flush();
});

sqliteTest('a cache file that is corrupt, or of another version, is ignored and every conversation is read again', async (t) => {
  for (const damage of [
    async (file) => fsp.writeFile(file, '{ not json'),
    async (file) => fsp.writeFile(file, JSON.stringify({ ...JSON.parse(await fsp.readFile(file, 'utf8')), version: 99 })),
  ]) {
    const base = await temp(t);
    const { a } = await twoConversations(base);
    const pinned = new Map([[a, { mtimeMs: 1, size: 1 }]]);

    const first = cachedScanner(base, { pinned });
    await first.scan();
    await first.flush();
    addTurn(a, { input: 7 }); // same stat key: a trusted cache would not show this turn
    await damage(antigravityCachePath(base));

    const second = await restartAndScan(base, { pinned });
    assert.deepEqual(inputs(second), [7, 10, 20]);
  }
});

sqliteTest('without an Antigravity folder the cache file is never opened', async (t) => {
  const base = await temp(t);
  await fsp.mkdir(path.join(base, 'cache'), { recursive: true });
  await fsp.writeFile(antigravityCachePath(base), '{}');
  const reads = [];

  const scanner = cachedScanner(base, { reads });
  await scanner.scan();
  await scanner.flush();
  assert.equal(reads.some((file) => file.includes('antigravity-cache')), false);
  assert.equal(await fsp.readFile(antigravityCachePath(base), 'utf8'), '{}', 'and it is not rewritten either');
});
