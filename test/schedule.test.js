import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { tick } from '../src/schedule.js';

function fixture(t) {
  const runs = mkdtempSync(join(tmpdir(), 'nightshift-clock-'));
  t.after(() => rmSync(runs, { recursive: true, force: true }));
  return (date, update = assert.fail) => tick(runs, update, new Date(date));
}

test('initialization, early firing, UTC boundary and duplicate trigger', async t => {
  const run = fixture(t);
  assert.equal(await run('2026-12-21T21:00Z'), 'initialized');
  assert.equal(await run('2026-12-22T01:59:59Z'), 'not due');
  assert.equal(await run('2026-12-22T02:00Z', () => 'applied'), 'applied');
  assert.equal(await run('2026-12-22T15:45Z'), 'not due');
});

test('downtime catches up once; exceptions and deferred quality checks remain retryable', async t => {
  const run = fixture(t);
  await run('2026-12-20T01:00Z');
  await assert.rejects(run('2026-12-24T06:00Z', () => { throw new Error('offline'); }), /offline/);
  assert.equal(await run('2026-12-24T06:15Z', () => 'deferred: gate'), 'deferred: gate');
  assert.equal(await run('2026-12-24T06:30Z', () => 'validated'), 'validated');
  assert.equal(await run('2026-12-25T01:59Z'), 'not due');
  assert.equal(await run('2026-12-25T02:00Z', () => 'applied'), 'applied');
});

test('a damaged checkpoint fails closed without overwriting it', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'nightshift-corrupt-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'nightly.json');
  writeFileSync(file, '{}');
  await assert.rejects(tick(dir, assert.fail), /Invalid nightly checkpoint/);
  assert.equal(readFileSync(file, 'utf8'), '{}');
});
