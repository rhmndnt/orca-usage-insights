import test from 'node:test';
import assert from 'node:assert/strict';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createScanner } from '../src/node/scan.mjs';
import { tableFromRecords } from '../src/core/table.mjs';

const T = '2026-10-01T10:00:00.000Z';

// A database-backed source double: scans to one table and reports one status per entry in `statuses`.
function fakeSource({ statuses, records = [], errors = 0, changed = true, id = 'fake-db' }) {
  const calls = { scan: [], flush: 0, reset: 0 };
  return {
    calls,
    async scan(options) {
      calls.scan.push(options);
      return {
        sources: [{ id, table: tableFromRecords(records) }],
        folders: statuses,
        files: statuses.length,
        errors,
        changed,
      };
    },
    async flush() {
      calls.flush++;
    },
    reset() {
      calls.reset++;
    },
  };
}

const status = (name) => ({ path: `/db/${name}`, kind: 'fake', source: 'default', state: 'ok', files: 1, records: 1, latestRecordAt: T });
const record = { key: 'k1', ts: T, provider: 'fake', model: 'm', project: 'p', sessionId: 's', cwd: '/w', host: 'h', input: 1, output: 2, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0 };

async function scanner(t, dbSources) {
  const base = await fsp.realpath(await fsp.mkdtemp(path.join(os.tmpdir(), 'usage-dbsrc-')));
  t.after(() => fsp.rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const claude = path.join(base, 'claude');
  const codex = path.join(base, 'codex');
  await fsp.mkdir(claude, { recursive: true });
  await fsp.mkdir(codex, { recursive: true });
  return createScanner({
    home: base,
    env: { CLAUDE_CONFIG_DIR: claude, CODEX_HOME: codex },
    cacheFile: path.join(base, 'cache', 'scan-cache-v3.json'),
    threads: 0,
    dbSources,
  });
}

test('a database-backed source can report several statuses, and its records, files, errors and changed flag reach the scan', async (t) => {
  const fake = fakeSource({ statuses: [status('ide'), status('cli')], records: [record], errors: 2 });
  const result = await (await scanner(t, [fake])).scan();
  assert.deepEqual(result.folders.filter((f) => f.kind === 'fake').map((f) => f.path), ['/db/ide', '/db/cli']);
  assert.equal(result.records.length, 1);
  assert.equal(result.files, 2);
  assert.equal(result.errors, 2);
  assert.equal(result.changed, true);
  assert.ok(result.sources.some((s) => s.id === 'fake-db'));
});

test('a source that reports no statuses adds no folder entries', async (t) => {
  const fake = fakeSource({ statuses: [], changed: false });
  const result = await (await scanner(t, [fake])).scan();
  assert.equal(result.folders.filter((f) => f.kind === 'fake').length, 0);
});

test('reset and flush reach every database-backed source, and a scan passes force and the turned-off list', async (t) => {
  const a = fakeSource({ statuses: [status('a')], id: 'a-db' });
  const b = fakeSource({ statuses: [status('b')], id: 'b-db' });
  const s = await scanner(t, [a, b]);
  s.setExtraRoots({ disabled: ['/off'] });
  await s.scan({ force: true });
  for (const fake of [a, b]) assert.deepEqual(fake.calls.scan, [{ force: true, disabled: ['/off'] }]);
  s.reset();
  await s.scan({ force: true });
  await s.flush();
  for (const fake of [a, b]) {
    assert.equal(fake.calls.reset, 1);
    assert.ok(fake.calls.flush >= 1);
  }
});
