// public/duckdb/readCache.js: saved read types survive a restart and are
// dropped when the file, its size or its header-row setting changes.
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const readCache = require('../../public/duckdb/readCache');

let dir;
let file;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tlx-readcache-'));
  file = path.join(dir, 'data.json');
  fs.writeFileSync(file, '{"a":1}\n');
  readCache.setDirectory(dir);
});

const restart = () => { readCache.flush(); readCache.setDirectory(dir); };

test('a saved value is found again after a restart', () => {
  readCache.set('json', file, 'read_json(x)');
  restart();
  assert.equal(readCache.get('json', file), 'read_json(x)');
  assert.ok(fs.existsSync(path.join(dir, readCache.FILE_NAME)));
});

test('editing the file makes it a miss', () => {
  readCache.set('json', file, 'read_json(x)');
  restart();
  fs.writeFileSync(file, '{"a":1,"b":2}\n');
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  assert.equal(readCache.get('json', file), undefined);
});

test('the same size but a new modified time is a miss too', () => {
  readCache.set('csv-overrides', file, ['id']);
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(file, later, later);
  assert.equal(readCache.get('csv-overrides', file), undefined);
});

test('kinds, sheets and header rows are kept apart', () => {
  readCache.set('xlsx', file, 'sheet A', { sheet: 'A' });
  readCache.set('xlsx', file, 'sheet B', { sheet: 'B' });
  assert.equal(readCache.get('xlsx', file, { sheet: 'A' }), 'sheet A');
  assert.equal(readCache.get('xlsx', file, { sheet: 'B' }), 'sheet B');
  assert.equal(readCache.get('json', file), undefined);
  readCache.set('csv-overrides', file, ['id'], { headerRow: 1 });
  assert.equal(readCache.get('csv-overrides', file, { headerRow: 3 }), undefined);
});

test('a missing file is a miss, and a corrupt cache file starts empty', () => {
  readCache.set('json', file, 'read_json(x)');
  restart();
  fs.rmSync(file);
  assert.equal(readCache.get('json', file), undefined);
  fs.writeFileSync(path.join(dir, readCache.FILE_NAME), '{not json');
  readCache.setDirectory(dir);
  assert.equal(readCache.get('json', file), undefined);
});
