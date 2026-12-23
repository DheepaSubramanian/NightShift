import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { inspect } from '../src/scanner.js';
import { scan } from '../src/workflow.js';

const item = { name: 'sample', installed: '1.2.3', locked: '1.2.3', range: '^1.2.3' };

test('classifies stable releases and flags incompatible metadata', async () => {
  for (const [version, type] of [['1.2.4', 'patch'], ['1.3.0', 'minor'], ['2.0.0', 'major']]) {
    const row = await inspect('.', item, async () => ({ version }));
    assert.equal(row.type, type);
    assert.equal(row.issues.length, type === 'major' ? 1 : 0);
  }
  const row = await inspect('.', item, async () => ({ version: '2.0.0-beta.1', engines: { node: '<1' },
    deprecated: true, peerDependencies: { missing: '*', optional: '*' },
    peerDependenciesMeta: { optional: { optional: true } } }));
  assert.equal(row.issues.length, 5);
  await assert.rejects(inspect('.', item, async () => ({ version: 'bad' })), /Invalid registry/);
});

test('never looks up prohibited scopes or non-registry specs', async () => {
  for (const change of [{ name: '@omega/core' }, { range: 'file:../local' }, { name: '../other' }]) {
    const row = await inspect('.', { ...item, ...change }, assert.fail);
    assert.ok(['blocked', 'unsupported'].includes(row.status));
  }
});

test('Tirion risk follows the registry evidence and survives a scanner restart', async t => {
  const root = mkdtempSync(join(tmpdir(), 'omega-risk-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dependencies = { first: '1.0.0', second: '1.0.0' };
  const packages = {};
  for (const name of Object.keys(dependencies)) {
    const path = `node_modules/${name}`;
    mkdirSync(join(root, path), { recursive: true });
    packages[path] = { version: '1.0.0' };
    writeFileSync(join(root, path, 'package.json'), JSON.stringify(packages[path]));
  }
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies }));
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages }));
  const prompts = [];
  const ask = (input, schema) => {
    prompts.push([input, schema]);
    return { risk: 'HIGH', reason: 'API removed', latest: '9.9.9' };
  };
  await assert.rejects(scan(root, root, async name => {
    if (name === 'second') throw new Error('offline');
    return { version: '1.1.0', releaseNotes: 'Removed old API' };
  }, ask), /offline/);
  const result = await scan(root, root, async () => ({ version: '1.0.0' }), ask);
  assert.equal(prompts.length, 1);
  assert.match(prompts[0][0], /Removed old API/);
  assert.ok(prompts[0][1].properties.risk);
  const [first, second] = JSON.parse(readFileSync(result.path, 'utf8')).dependencies;
  assert.deepEqual(first.assessment, { risk: 'HIGH', reason: 'API removed' });
  assert.equal(first.latest, '1.1.0');
  assert.equal(second.assessment, undefined);
});

test('restarts a failed Omega scan without repeating the completed lookup', async t => {
  const root = mkdtempSync(join(tmpdir(), 'omega-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { first: '*', second: '*' } }));
  writeFileSync(join(root, 'package-lock.json'), '{"packages":{}}');
  const calls = [];
  const query = async name => {
    calls.push(name);
    if (calls.length === 2) throw new Error('registry offline');
    return { version: '1.0.0' };
  };
  await assert.rejects(scan(root, root, query), /registry offline/);
  const { path, dependencies } = await scan(root, root, query);
  assert.deepEqual(calls, ['first', 'second', 'second']);
  assert.equal(dependencies.length, 2);
  const events = readFileSync(join(dirname(path), 'events.jsonl'), 'utf8').trim().split('\n');
  assert.ok(events.every(line => Number.isFinite(Date.parse(JSON.parse(line).timestamp))));
});
