import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { decisions, evaluate } from '../src/manager.js';
import { stage, verifyLock } from '../src/stage.js';
import { promote, recover } from '../src/transaction.js';

function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'manager-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

const row = { name: 'sample', installed: '1.0.0', range: '1.0.0', locked: '1.0.0', latest: '1.1.0',
  published: '2020-01-01', issues: ['Outside declared range'], status: 'update' };

test('Omega manager accepts mature pinned updates and holds back a mixed family', async t => {
  const plan = await evaluate([row, { ...row, name: '@future-agi/omega-sdk' },
    { ...row, name: '@future-agi/omega-core', published: null }], temporary(t));
  assert.equal(plan[0].reason, null);
  assert.match(plan[1].reason, /together/);
  assert.match(plan[2].reason, /age/);
  for (const change of [{ latest: '2.0.0' }, { published: new Date().toISOString() },
    { issues: ['Deprecated release'] }, { status: 'blocked' }, { range: '^1' }]) {
    assert.ok(decisions([{ ...row, ...change }])[0].reason);
  }
});

test('Tirion can hold an eligible Omega family but never bypass policy or set versions', async t => {
  const prompts = [];
  const plan = await evaluate([
    { ...row, name: '@future-agi/omega-sdk' }, { ...row, name: '@future-agi/omega-core' },
    { ...row, latest: '2.0.0' }, { ...row, assessment: { risk: 'HIGH', reason: 'API removed' } }, row,
  ], temporary(t), input => {
    prompts.push(input);
    return { decision: input.includes('omega-sdk') ? 'DEFER' : 'UPDATE', reason: 'Review API', to: '9.0.0' };
  });
  assert.equal(prompts.length, 4);
  assert.match(prompts[2], /API removed/);
  assert.match(plan[0].reason, /deferred/);
  assert.match(plan[1].reason, /together/);
  assert.match(plan[2].reason, /version policy/);
  assert.match(plan[3].reason, /high risk/);
  assert.equal(plan[4].reason, null);
  assert.equal(plan[4].to, row.latest);
});

test('missing or malformed analysis falls back to local eligibility only', async t => {
  const replies = [null, { decision: 'APPLY' }, { decision: 'DEFER', reason: ' ' }, { decision: 'UPDATE', reason: 'x'.repeat(401) }];
  const plan = await evaluate(Array(5).fill(row), temporary(t), () => {
    if (!replies.length) throw new Error('offline');
    return replies.shift();
  });
  assert.ok(plan.every(item => item.reason === null && item.recommendation.decision === 'UNAVAILABLE'));
});

function packages(version) {
  return { 'node_modules/sample': { version, integrity: 'sha512-test',
    resolved: `https://registry.npmjs.org/sample/-/sample-${version}.tgz` } };
}

test('rejects unexpected lock changes and forbidden scopes before installation', () => {
  assert.throws(() => verifyLock({}, packages('1.0.0'), []), /tree changed/);
  assert.throws(() => verifyLock(packages('1.0.0'), packages('1.1.0'), []), /Unexpected/);
  const blocked = { 'node_modules/@omega/core': {} };
  assert.throws(() => verifyLock(blocked, blocked, []), /Unsupported/);
});

function fixture(t) {
  const root = temporary(t);
  for (const name of ['src', 'test', 'node_modules', '.update-work']) mkdirSync(join(root, name));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ dependencies: { sample: row.installed } }));
  writeFileSync(join(root, 'package-lock.json'), JSON.stringify({ packages: packages(row.installed) }));
  writeFileSync(join(root, 'sonar-project.properties'), '');
  return root;
}

for (const outcome of ['test', 'sonar', 'dry', 'apply', 'unconfigured', 'drift']) {
  test(`staged batch: ${outcome}`, t => {
    const root = fixture(t);
    const before = readFileSync(join(root, 'package.json'), 'utf8');
    const env = { ...process.env };
    t.after(() => { process.env = env; });
    process.env.SONAR_HOST_URL = 'fixture';
    process.env.SONAR_TOKEN = outcome === 'unconfigured' ? '' : 'fixture';
    const run = (dir, args) => {
      assert.notEqual(dir, root);
      if (args[0] === 'install') writeFileSync(join(dir, 'package-lock.json'), JSON.stringify({ packages: packages(row.latest) }));
      if (args[0] === 'ci') mkdirSync(join(dir, 'node_modules'));
      if (args.includes('sonar') && outcome === 'drift') writeFileSync(join(root, 'src', 'new.js'), '');
      if (args.includes(outcome === 'test' ? 'test:coverage' : outcome)) throw new Error('gate failed');
    };
    const events = [];
    const execute = () => stage(root, decisions([row]), outcome !== 'dry', step => events.push(step), run);
    if (['test', 'sonar'].includes(outcome)) assert.throws(execute, /gate failed/);
    else if (outcome === 'drift') assert.throws(execute, /Source changed/);
    else assert.match(execute(), /applied|validated|deferred/);
    const after = readFileSync(join(root, 'package.json'), 'utf8');
    if (outcome === 'apply') {
      assert.equal(JSON.parse(after).dependencies.sample, row.latest);
      assert.deepEqual(events, ['resolve', 'install', 'tree', 'tests', 'sonarqube', 'SonarQube gate passed', 'promote']);
    } else assert.equal(after, before);
  });
}

test('a failed move restores prior files and interrupted promotion recovers on startup', t => {
  const root = fixture(t);
  const work = join(root, '.update-work');
  mkdirSync(join(work, 'candidate'));
  writeFileSync(join(work, 'candidate', 'package.json'), 'candidate');
  assert.throws(() => promote(root), /ENOENT/);
  assert.ok(existsSync(join(root, 'package-lock.json')));
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'))).dependencies.sample, row.installed);
  mkdirSync(join(work, 'rollback'));
  writeFileSync(join(work, 'rollback', 'package-lock.json'), 'old');
  assert.equal(recover(root), true);
  assert.equal(readFileSync(join(root, 'package-lock.json'), 'utf8'), 'old');
  assert.equal(recover(root), false);
});
