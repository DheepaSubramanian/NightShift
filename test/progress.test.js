import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { progress } from '../src/progress.js';

test('a partial temporary write cannot replace the last saved step', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'omega-progress-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = progress(dir);
  assert.equal(store.load(), undefined);
  const timestamp = new Date().toISOString();
  const checkpoint = { phase: 'after_superstep', nextNodeIds: ['second'] };
  store.onEvent({ timestamp, kind: 'workflow.step.finished', nodeId: 'first' });
  store.onEvent({ timestamp, kind: 'workflow.checkpointed', checkpoint });
  writeFileSync(join(dir, 'checkpoint.json.tmp'), '{');
  assert.deepEqual(progress(dir).load(), checkpoint);
  const lines = readFileSync(join(dir, 'events.jsonl'), 'utf8').trim().split('\n');
  assert.equal(lines.length, 2);
  assert.deepEqual(JSON.parse(lines[0]), { timestamp, kind: 'workflow.step.finished', nodeId: 'first' });
  writeFileSync(join(dir, 'checkpoint.json'), '{');
  assert.throws(store.load, SyntaxError);
});
