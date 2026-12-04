// Shared fixture builders for the Antigravity tests: hand-encoded protobuf blobs and the SQLite databases
// Antigravity writes (one per conversation, plus the data folder's summaries). Temp folders only.
import test from 'node:test';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export let DatabaseSync = null;
try {
  ({ DatabaseSync } = await import('node:sqlite'));
} catch {}
export const sqliteTest = DatabaseSync
  ? test
  : (name, fn) => test(name, { skip: 'node:sqlite unavailable' }, fn);

// Hand-encoded protobuf, as the Antigravity IDE writes it: tag = (field << 3) | wire type.
export const varint = (n) => {
  const out = [];
  let v = BigInt(n);
  while (v > 0x7fn) {
    out.push(Number(v & 0x7fn) | 0x80);
    v >>= 7n;
  }
  out.push(Number(v));
  return Buffer.from(out);
};
export const tag = (field, wire) => varint((field << 3) | wire);
export const num = (field, value) => Buffer.concat([tag(field, 0), varint(value)]);
export const len = (field, payload) => {
  const buf = typeof payload === 'string' ? Buffer.from(payload, 'utf8') : payload;
  return Buffer.concat([tag(field, 2), varint(buf.length), buf]);
};
export const pair = (key, value) => len(20, Buffer.concat([len(1, key), len(2, value)]));

// A gen_metadata blob: G.1 = M, M.4 = usage, M.19 = base model, M.20 = key/value pairs.
// `usage: false` leaves M.4 out; `wrapper: false` writes the message without the G.1 wrapper.
export function genBlob({ stepIndex, model = 'gemini-4-carbon', input, output, cacheRead, thinking, response, extra = [], usage: withUsage = true, wrapper = true }) {
  const usage = Buffer.concat([
    ...(input === undefined ? [] : [num(2, input)]),
    ...(output === undefined ? [] : [num(3, output)]),
    ...(cacheRead === undefined ? [] : [num(5, cacheRead)]),
    ...(thinking === undefined ? [] : [num(9, thinking)]),
    ...(response === undefined ? [] : [num(10, response)]),
  ]);
  const message = Buffer.concat([
    ...(withUsage ? [len(4, usage)] : []),
    ...(model === null ? [] : [len(19, model)]),
    ...(stepIndex === undefined ? [] : [pair('last_step_index', String(stepIndex))]),
    ...extra,
  ]);
  return wrapper ? len(1, message) : message;
}

// A step's metadata: field 1 = creation timestamp { 1: seconds, 2: nanos }.
export const stepMetadata = (ms) => len(1, Buffer.concat([num(1, Math.floor(ms / 1000)), num(2, (ms % 1000) * 1_000_000)]));

export function createConversation(file, { turns = [], steps = [] } = {}) {
  const db = new DatabaseSync(file);
  db.exec(`
    CREATE TABLE gen_metadata (idx integer PRIMARY KEY, data blob, size integer NOT NULL DEFAULT 0);
    CREATE TABLE steps (idx integer PRIMARY KEY, step_type integer NOT NULL DEFAULT 0, status integer NOT NULL DEFAULT 0, metadata blob);
  `);
  turns.forEach((data, idx) => db.prepare('INSERT INTO gen_metadata (idx, data) VALUES (?, ?)').run(idx, data));
  for (const step of steps) db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, 15, 3, ?)').run(step.idx, stepMetadata(step.ms));
  db.close();
}

// A data folder's `conversation_summaries.db`, which sits next to `conversations/`.
export function createSummaries(file, rows) {
  const db = new DatabaseSync(file);
  db.exec(`CREATE TABLE conversation_summaries(conversation_id text PRIMARY KEY, workspace_uris text NOT NULL, last_modified_time text NOT NULL DEFAULT '', last_user_input_time text NOT NULL DEFAULT '', parent_conversation_id text NOT NULL DEFAULT '', nesting_depth integer NOT NULL DEFAULT 0)`);
  for (const row of rows) {
    const uris = typeof row.uris === 'string' ? row.uris : JSON.stringify(row.uris ?? []);
    db.prepare('INSERT INTO conversation_summaries (conversation_id, workspace_uris, parent_conversation_id, nesting_depth) VALUES (?, ?, ?, ?)').run(row.id, uris, row.parent ?? '', row.depth ?? 0);
  }
  db.close();
}

// A conversation with one model call at step `ms`.
export function goodConversation(file, { input = 10, ms = T0 } = {}) {
  createConversation(file, { turns: [genBlob({ stepIndex: 0, input, output: 5 })], steps: [{ idx: 1, ms }] });
}

export const T0 = Date.UTC(2026, 10, 20, 9, 30, 0, 250);

export async function temp(t, prefix = 'usage-antigravity-') {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), prefix)));
  t.after(() => fsp.rm(base, { recursive: true, force: true }));
  return base;
}
