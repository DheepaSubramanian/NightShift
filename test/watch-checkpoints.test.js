import test from 'node:test';
import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { forward } from '../src/watch-checkpoints.js';

test('watch log backfills saved and loaded checkpoints and follows new events exactly once', t => {
  const root = mkdtempSync(join(tmpdir(), 'watch-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = join(root, 'watch.log');
  const timestamp = '2026-01-01T00:00:01.000Z';
  const until = Date.parse(timestamp);
  writeFileSync(log, '2026-01-01T00:00:00.000Z  Monitoring started\n');
  const drill = join(root, 'recovery-test');
  const scan = join(drill, 'scan-one');
  const repo = join(root, 'repositories', 'a'.repeat(64));
  const events = JSON.stringify({ timestamp, kind: 'workflow.checkpointed', superstep: 3, phase: 'after_superstep', secret: 'private' });
  for (const path of [scan, join(root, 'update-one'), join(repo, 'reports', 'flake-one', 'diagnosis'), join(repo, 'source'), join(root, 'review-a', 'b'.repeat(64), 'validation')]) {
    mkdirSync(path, { recursive: true });
    writeFileSync(join(path, 'events.jsonl'), events + '\n');
  }
  writeFileSync(join(drill, 'recovery.log'), `${timestamp} Stopped with 3 saved dependencies; restarting\n${timestamp} private\n`);
  const path = join(scan, 'events.jsonl');
  appendFileSync(path, `invalid\n${events.replace('2026', '2025')}\n${events.replace('2026', '2027')}\n${JSON.stringify({ timestamp, kind: 'checkpoint loaded' })}`);
  assert.equal(forward(root, log, until), 5);
  assert.equal(forward(root, log, until), 0);
  appendFileSync(path, '\n');
  assert.equal(forward(root, log, until), 1);
  const text = readFileSync(log, 'utf8');
  assert.match(text, /recovery test .*Dependency Scanner .*checkpoint loaded/);
  assert.match(text, /step=3 phase=after_superstep/);
  assert.match(text, /Stopped with 3 saved/);
  assert.doesNotMatch(text, /private|source\/|2025|2027/);
});
