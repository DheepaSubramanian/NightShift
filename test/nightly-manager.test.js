import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Node's test runner isolates this file in its own process. Exercise the actual
// Task Scheduler entry point with neither the real checkout nor its .env.
test('nightly entry point initializes once, skips duplicate work and preserves a failed night', async t => {
  const original = { cwd: process.cwd(), argv: process.argv, env: process.env, code: process.exitCode };
  const dir = mkdtempSync(join(tmpdir(), 'nightly-manager-'));
  t.after(() => {
    process.chdir(original.cwd);
    process.argv = original.argv;
    process.env = original.env;
    process.exitCode = original.code;
    rmSync(dir, { recursive: true, force: true });
  });
  process.chdir(dir);
  process.argv = [process.execPath, 'src/manage.js', '--nightly'];
  process.env = { ...original.env, RUNS_DIRECTORY: 'runs', TARGET_PROJECT_PATH: '.', npm_execpath: process.execPath };
  const checkpoint = join(dir, 'runs', 'nightly.json');
  await import('../src/manage.js?initialize');
  assert.ok(existsSync(checkpoint));
  await import('../src/manage.js?repeat');
  assert.equal(readdirSync('runs').filter(name => name.startsWith('update-')).length, 0);

  // A missing manifest must produce an unsuccessful task result and a retryable checkpoint.
  const previous = JSON.stringify({ lastRunAt: '2020-01-01T02:00:00.000Z' });
  writeFileSync(checkpoint, previous);
  await import('../src/manage.js?due');
  const code = process.exitCode;
  process.exitCode = original.code;
  assert.equal(code, 1);
  assert.equal(readFileSync(checkpoint, 'utf8'), previous);
  const run = readdirSync('runs').find(name => name.startsWith('update-'));
  const report = JSON.parse(readFileSync(join('runs', run, 'decisions.json'), 'utf8'));
  assert.equal(report.apply, true);
  assert.equal(report.status, 'failed');
  assert.match(report.error, /package.json/);
});
