// Ticket #7: every place Antigravity keeps conversations on the machine is its own source of the one
// `antigravity` provider. Tests go through the scanner; fixtures live in temp folders only.
import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createAntigravitySource } from '../src/node/antigravity-source.mjs';
import { createScanner } from '../src/node/scan.mjs';
import { createSummaries, goodConversation, sqliteTest, temp } from './antigravity-fixtures.mjs';

// A data folder holding one conversation database per id.
async function dbFolder(dir, ids = ['11111111-2222-3333-4444-555555555555'], input = 10) {
  await fsp.mkdir(path.join(dir, 'conversations'), { recursive: true });
  for (const id of ids) goodConversation(path.join(dir, 'conversations', `${id}.db`), { input });
  return dir;
}

const userData = (base) => path.join(base, 'orca');
const orcaHome = (base, chat) => path.join(userData(base), chat, 'antigravity-acp');
const scannerFor = (base, env = {}) =>
  createScanner({ home: base, env: { HOME: base, ORCA_USER_DATA_PATH: userData(base), ...env }, threads: 0 });
const antigravityFolders = (run) => run.folders.filter((f) => f.kind === 'antigravity');
const summary = (folders) => folders.map((f) => [f.path, f.state, f.files, f.records]);

sqliteTest('the CLI folder is a source of its own when it holds conversation databases', async (t) => {
  const base = await temp(t);
  const cli = await dbFolder(path.join(base, '.gemini', 'antigravity-cli'));

  const run = await scannerFor(base).scan();
  assert.deepEqual(summary(antigravityFolders(run)), [[cli, 'ok', 1, 1]]);
  assert.equal(run.records.toRecords()[0].provider, 'antigravity');
});

sqliteTest('every Orca Antigravity chat home is a source, found under ORCA_USER_DATA_PATH', async (t) => {
  const base = await temp(t);
  const chat = await dbFolder(orcaHome(base, 'antigravity-chat'));
  const agy = await dbFolder(orcaHome(base, 'antigravity-agy-chat'), ['aaaaaaaa-0000-0000-0000-000000000001', 'aaaaaaaa-0000-0000-0000-000000000002']);
  // Other Orca folders, and a chat folder without the data folder, are not sources.
  await fsp.mkdir(path.join(userData(base), 'claude-profiles'), { recursive: true });
  await fsp.mkdir(path.join(userData(base), 'antigravity-empty-chat'), { recursive: true });

  const run = await scannerFor(base).scan();
  assert.deepEqual(summary(antigravityFolders(run)), [[agy, 'ok', 2, 2], [chat, 'ok', 1, 1]], 'listed in folder-name order');
  assert.equal(run.records.length, 3);
  assert.deepEqual([...new Set(run.records.toRecords().map((r) => r.provider))], ['antigravity']);
});

sqliteTest('without ORCA_USER_DATA_PATH the Orca chat homes are found under the OS default', async (t) => {
  const base = await temp(t);
  const dir = await dbFolder(path.join(base, 'Library', 'Application Support', 'orca', 'antigravity-chat', 'antigravity-acp'));
  const scanner = createScanner({ home: base, env: { HOME: base }, platform: 'darwin', threads: 0 });

  const run = await scanner.scan();
  assert.deepEqual(summary(antigravityFolders(run)), [[dir, 'ok', 1, 1]]);
});

sqliteTest('each source is turned off on its own and the others stay counted', async (t) => {
  const base = await temp(t);
  const ide = await dbFolder(path.join(base, '.gemini', 'antigravity'), ['11111111-0000-0000-0000-000000000001']);
  const cli = await dbFolder(path.join(base, '.gemini', 'antigravity-cli'), ['22222222-0000-0000-0000-000000000001']);
  const chat = await dbFolder(orcaHome(base, 'antigravity-chat'), ['33333333-0000-0000-0000-000000000001']);
  const agy = await dbFolder(orcaHome(base, 'antigravity-agy-chat'), ['44444444-0000-0000-0000-000000000001']);
  const scanner = scannerFor(base);
  const states = async (disabled) => {
    scanner.setExtraRoots({ disabled });
    const run = await scanner.scan({ force: true });
    return { states: Object.fromEntries(antigravityFolders(run).map((f) => [f.path, f.state])), turns: run.records.length };
  };

  assert.deepEqual(await states([]), { states: { [ide]: 'ok', [cli]: 'ok', [chat]: 'ok', [agy]: 'ok' }, turns: 4 });
  assert.deepEqual(await states([cli]), { states: { [ide]: 'ok', [cli]: 'off', [chat]: 'ok', [agy]: 'ok' }, turns: 3 });
  assert.deepEqual(await states([chat]), { states: { [ide]: 'ok', [cli]: 'ok', [chat]: 'off', [agy]: 'ok' }, turns: 3 });
  assert.deepEqual(await states([chat, agy]), { states: { [ide]: 'ok', [cli]: 'ok', [chat]: 'off', [agy]: 'off' }, turns: 2 });
  assert.deepEqual(await states([]), { states: { [ide]: 'ok', [cli]: 'ok', [chat]: 'ok', [agy]: 'ok' }, turns: 4 });
});

// Orca runs Antigravity in a terminal (`agy`) with a data folder of its own per session:
// `<Orca user data>/agy-sessions/<session>`, the conversations directly inside it, no `antigravity-acp`.
const agySession = (base, session) => path.join(userData(base), 'agy-sessions', session);

sqliteTest("each of Orca's terminal Antigravity sessions is a source, and can be turned off", async (t) => {
  const base = await temp(t);
  const chat = await dbFolder(orcaHome(base, 'antigravity-chat'), ['77777777-0000-0000-0000-000000000001']);
  const first = await dbFolder(agySession(base, '22ff8bea814e73490a1e7c8504e0cfd8'), ['88888888-0000-0000-0000-000000000001', '88888888-0000-0000-0000-000000000002']);
  const second = await dbFolder(agySession(base, 'a3a2b0efa1212fc3ca469e8809f34c99'), ['99999999-0000-0000-0000-000000000001']);
  // A session that has not written a conversation yet is not a source.
  await fsp.mkdir(path.join(agySession(base, '0000empty0000000'), 'conversations'), { recursive: true });
  const scanner = scannerFor(base);

  const run = await scanner.scan();
  assert.deepEqual(summary(antigravityFolders(run)), [[chat, 'ok', 1, 1], [first, 'ok', 2, 2], [second, 'ok', 1, 1]]);
  assert.deepEqual(antigravityFolders(run).map((f) => f.source), ['orca', 'orca', 'orca']);
  assert.equal(run.records.length, 4);

  scanner.setExtraRoots({ disabled: [first] });
  const off = await scanner.scan({ force: true });
  assert.deepEqual(Object.fromEntries(antigravityFolders(off).map((f) => [f.path, f.state])), { [chat]: 'ok', [first]: 'off', [second]: 'ok' });
  assert.equal(off.records.length, 2);
});

// T3 Code runs Antigravity with a data folder of its own per T3 Code instance:
// `~/.t3/userdata/providers/antigravity/<instance>/antigravity-acp`.
const t3Home = (base, instance) => path.join(base, '.t3', 'userdata', 'providers', 'antigravity', instance, 'antigravity-acp');

sqliteTest("each of T3 Code's Antigravity data folders is a source, and can be turned off", async (t) => {
  const base = await temp(t);
  const ide = await dbFolder(path.join(base, '.gemini', 'antigravity'), ['11111111-0000-0000-0000-000000000001']);
  const first = await dbFolder(t3Home(base, 'ac0a3dfd6ddd'), ['55555555-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000002']);
  const second = await dbFolder(t3Home(base, 'ff00aa11bb22'), ['66666666-0000-0000-0000-000000000001']);
  // An instance folder without conversation databases is not a source.
  await fsp.mkdir(path.join(t3Home(base, '0000empty000'), 'conversations'), { recursive: true });
  const scanner = scannerFor(base);

  const run = await scanner.scan();
  assert.deepEqual(summary(antigravityFolders(run)), [[ide, 'ok', 1, 1], [first, 'ok', 2, 2], [second, 'ok', 1, 1]]);
  assert.deepEqual(antigravityFolders(run).map((f) => f.source), ['default', 't3', 't3']);
  assert.deepEqual([...new Set(run.records.toRecords().map((r) => r.provider))], ['antigravity']);

  scanner.setExtraRoots({ disabled: [first] });
  const off = await scanner.scan({ force: true });
  assert.deepEqual(Object.fromEntries(antigravityFolders(off).map((f) => [f.path, f.state])), { [ide]: 'ok', [first]: 'off', [second]: 'ok' });
  assert.equal(off.records.length, 2);
});

// The summaries database sits in each data folder, next to `conversations/`: CLI and Orca chat conversations
// get their session and project from their own folder's file, not from the IDE's.

sqliteTest('the CLI and Orca chat sources read sessions and projects from their own summaries', async (t) => {
  const base = await temp(t);
  const parent = '11111111-0000-0000-0000-000000000001';
  const child = '11111111-0000-0000-0000-000000000002';
  const cli = await dbFolder(path.join(base, '.gemini', 'antigravity-cli'), [parent, child]);
  const chat = await dbFolder(orcaHome(base, 'antigravity-chat'), ['22222222-0000-0000-0000-000000000001']);
  createSummaries(path.join(cli, 'conversation_summaries.db'), [
    { id: parent, uris: ['file:///work/cli-app'] },
    { id: child, uris: ['file:///work/cli-app'], parent, depth: 1 },
  ]);
  createSummaries(path.join(chat, 'conversation_summaries.db'), [{ id: '22222222-0000-0000-0000-000000000001', uris: ['file:///work/chat-app'] }]);

  const run = await scannerFor(base).scan();
  const byId = Object.fromEntries(run.records.toRecords().map((r) => [r.sessionId + '|' + r.project, true]));
  assert.deepEqual(Object.keys(byId).sort(), [`${parent}|cli-app`, '22222222-0000-0000-0000-000000000001|chat-app'].sort());
  assert.equal(run.records.length, 3, 'the child turn belongs to its parent session, not a session of its own');
});

sqliteTest('a folder with only .pb conversations, or none, is not a source', async (t) => {
  const base = await temp(t);
  const pbOnly = path.join(base, '.gemini', 'antigravity-cli', 'conversations');
  await fsp.mkdir(pbOnly, { recursive: true });
  await fsp.writeFile(path.join(pbOnly, 'aaaaaaaa-0000-0000-0000-000000000000.pb'), 'encrypted');
  await fsp.mkdir(path.join(base, '.gemini', 'antigravity', 'conversations'), { recursive: true });
  const chatConversations = path.join(orcaHome(base, 'antigravity-chat'), 'conversations');
  await fsp.mkdir(path.join(chatConversations, 'subagents'), { recursive: true });
  await fsp.writeFile(path.join(chatConversations, 'bbbbbbbb-0000-0000-0000-000000000000.meta'), '{}');
  await fsp.writeFile(path.join(chatConversations, 'bbbbbbbb-0000-0000-0000-000000000000.db-wal'), '');
  await fsp.mkdir(orcaHome(base, 'antigravity-agy-chat'), { recursive: true }); // no conversations folder at all

  const run = await scannerFor(base).scan();
  assert.deepEqual(antigravityFolders(run), []);
  assert.equal(run.errors, 0);
});

sqliteTest('a .pb-only folder is not listed even when it is turned off', async (t) => {
  const base = await temp(t);
  const dir = path.join(base, '.gemini', 'antigravity-cli');
  await fsp.mkdir(path.join(dir, 'conversations'), { recursive: true });
  await fsp.writeFile(path.join(dir, 'conversations', 'aaaaaaaa-0000-0000-0000-000000000000.pb'), 'encrypted');
  const scanner = scannerFor(base);
  scanner.setExtraRoots({ disabled: [dir] });
  assert.deepEqual(antigravityFolders(await scanner.scan()), []);
});

// Windows and Linux are checked through the paths the source looks at, since the temp folders here are POSIX.
async function listedFolders({ platform, env, home }) {
  const listed = [];
  const fs = {
    ...fsp,
    async readdir(dir, options) {
      listed.push(dir);
      return fsp.readdir(dir, options);
    },
  };
  await createAntigravitySource({ platform, env, home, fs }).scan();
  return listed;
}

test('the Windows locations: .gemini under USERPROFILE, Orca user data under APPDATA', async () => {
  const listed = await listedFolders({
    platform: 'win32',
    env: { USERPROFILE: 'Z:\\nope\\u', APPDATA: 'Z:\\nope\\roaming' },
    home: 'Z:\\unused',
  });
  assert.ok(listed.includes('Z:\\nope\\u\\.gemini\\antigravity-cli\\conversations'));
  assert.ok(listed.includes('Z:\\nope\\roaming\\orca'), 'Orca user data is listed to find the chat homes');
});

test('the Linux locations: .gemini under HOME, Orca user data under XDG_CONFIG_HOME or ~/.config', async () => {
  const withXdg = await listedFolders({ platform: 'linux', env: { HOME: '/nope/h', XDG_CONFIG_HOME: '/nope/xdg' }, home: '/unused' });
  assert.ok(withXdg.includes('/nope/h/.gemini/antigravity-cli/conversations'));
  assert.ok(withXdg.includes('/nope/xdg/orca'));
  const plain = await listedFolders({ platform: 'linux', env: { HOME: '/nope/h' }, home: '/unused' });
  assert.ok(plain.includes('/nope/h/.config/orca'));
  const override = await listedFolders({ platform: 'linux', env: { HOME: '/nope/h', ORCA_USER_DATA_PATH: '/nope/data' }, home: '/unused' });
  assert.ok(override.includes('/nope/data'));
  assert.equal(override.includes('/nope/h/.config/orca'), false);
});
