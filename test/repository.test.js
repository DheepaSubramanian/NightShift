import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { dashboard } from '../src/dashboard.js';
import {
  checkout,
  projects,
  projectName,
  workspace,
  childEnvironment,
} from '../src/repository.js';
import { commands, prepare, discover } from '../src/repository-checks.js';
import { runProject } from '../src/repository-worker.js';
import { nightlyProjects } from '../src/repository-api.js';
import { reviewQueue } from '../src/reviews.js';
import { classifyRepository } from '../src/flake-probe.js';

const url = 'https://github.com/fastify/accept-negotiator';
const request = { url, trusted: true, nightly: true };
const revision = 'a'.repeat(40);
function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'nightshift-repo-'));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 2 }));
  return dir;
}
function clone(dir) {
  const root = join(dir, 'download');
  mkdirSync(join(root, 'src'), { recursive: true });
  mkdirSync(join(root, 'test'));
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ type: 'module', devDependencies: { sample: '1.0.0' } }),
  );
  writeFileSync(join(root, 'index.js'), 'export const n=1;');
  writeFileSync(
    join(root, 'src', 'foo.js'),
    'function trim(n){return n.trim()}\nfunction clean(n){return trim(n)}\nexport function greet(n){return clean(n)}',
  );
  writeFileSync(
    join(root, 'test', 'basic.test.js'),
    `import test from 'node:test';import {n} from '../index.js'; test('same',()=>{if(n!==1)throw Error()}); test('same',()=>{});`,
  );
  return { root, revision };
}
function install(root, args) {
  const version = JSON.parse(readFileSync(join(root, 'package.json')))
    .devDependencies.sample;
  const entry = {
    version,
    integrity: 'sha512-example',
    resolved: `https://registry.npmjs.org/sample/-/sample-${version}.tgz`,
  };
  if (args[0] === 'install')
    writeFileSync(
      join(root, 'package-lock.json'),
      JSON.stringify({ packages: { 'node_modules/sample': entry } }),
    );
  if (args[0] === 'ci') {
    mkdirSync(join(root, 'node_modules', 'sample'), { recursive: true });
    writeFileSync(
      join(root, 'node_modules', 'sample', 'package.json'),
      JSON.stringify({ version }),
    );
  }
}
const query = async () => ({
  version: '1.0.1',
  time: { '1.0.1': '2020-01-01' },
});

test('canonical public URLs only, separate workspaces, no Git prompts or inherited credentials', (t) => {
  const dir = fixture(t);
  assert.equal(projectName(`${url}.git/`), projectName(url));
  for (const bad of [
    'file:///tmp',
    'https://github.com.evil/a/b',
    url + '/tree/main',
    url + '?x',
    url + '#x',
    url + '/..',
    'https://github.com/org/..',
    'https://user@github.com/a/b',
    null,
  ])
    assert.throws(() => projectName(bad));
  assert.notEqual(workspace(dir, 'a/b'), workspace(dir, 'a/c'));
  const calls = [];
  assert.equal(
    checkout(dir, projectName(url), (exe, args, opts) => {
      calls.push({ exe, args, opts });
      return revision;
    }).revision,
    revision,
  );
  assert.ok(calls[0].args.includes(`${url}.git`));
  assert.equal(calls[0].opts.env.GIT_TERMINAL_PROMPT, '0');
  assert.equal(childEnvironment(dir).SONAR_TOKEN, undefined);
});

test('reject prohibited scopes and untrusted repositories before package installation', async (t) => {
  const base = fixture(t);
  await assert.rejects(
    runProject(base, { url }, { clone: assert.fail }),
    /Trust/,
  );
  const { root } = clone(base);
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ dependencies: { '@omega/core': '1.0.0' } }),
  );
  assert.throws(() => prepare(root, assert.fail), /Unsupported dependency/);
  writeFileSync(join(root, 'package.json'), '{}');
  writeFileSync(
    join(root, 'package-lock.json'),
    JSON.stringify({ packages: { 'node_modules/@omega/core': {} } }),
  );
  assert.throws(() => prepare(root, assert.fail), /Unsupported lockfile/);
});

test('external duplicate titles remain countable; mixed or missing cases are inconclusive, not patch targets', () => {
  const pass = { name: 'x', line: 1, file: 'test/a.test.js', result: 'pass' };
  const group = [pass, pass];
  assert.deepEqual(
    classifyRepository([group, group]).map((r) => r.state),
    ['stable', 'stable'],
  );
  for (const rows of [
    [pass],
    [pass, { ...pass, result: 'fail' }],
    [pass, { ...pass, skipped: true }],
  ])
    assert.ok(
      classifyRepository([group, rows]).every(
        (r) => r.state === 'inconclusive',
      ),
    );
});

test('trusted project stages updates and isolates approval, tests and gate before promotion', async (t) => {
  const base = fixture(t);
  const env = process.env;
  process.env = { ...env, SONAR_HOST_URL: 'fixture', SONAR_TOKEN: 'fixture' };
  t.after(() => {
    process.env = env;
  });
  const checks = [];
  function run(root, args) {
    install(root, args);
    if (args[0] === 'run') {
      assert.ok(existsSync(join(root, 'index.js')));
      checks.push(args[1]);
    }
  }
  const state = await runProject(base, request, { clone, query, run });
  assert.equal(state.update, 'applied');
  assert.match(state.tests, /2 tests × 3 runs/);
  assert.deepEqual(checks, ['test:coverage', 'sonar']);
  const dir = workspace(base, state.project);
  const source = join(dir, 'source', 'src', 'foo.js');
  assert.doesNotMatch(readFileSync(source, 'utf8'), /\/\*\*/);
  const queue = reviewQueue(join(dir, 'reports'));
  try {
    const [row] = queue.list();
    assert.equal(row.status, 'Pending');
    queue.decide(row.id, 'Approved');
    await runProject(
      base,
      { ...request, review: true },
      { run, clone: assert.fail },
    );
    assert.equal(queue.list()[0].status, 'Applied');
    assert.match(readFileSync(source, 'utf8'), /foo\.helpers\.js/);
    assert.equal(checks.length, 4);
  } finally {
    queue.close();
  }
  const scheduled = [];
  await nightlyProjects(base, async (_, r) => scheduled.push(r));
  assert.equal(scheduled[0].url, url);
  assert.equal(projects(base).length, 1);
});

test('a failing external quality gate preserves source and the original dependency pin', async (t) => {
  const base = fixture(t);
  const old = process.env;
  process.env = { ...old, SONAR_HOST_URL: 'fixture', SONAR_TOKEN: 'fixture' };
  t.after(() => {
    process.env = old;
  });
  await assert.rejects(
    runProject(base, request, {
      clone,
      query,
      run(root, args) {
        install(root, args);
        if (args[1] === 'sonar') throw new Error('rejected');
      },
    }),
    /rejected/,
  );
  const [row] = projects(base);
  assert.equal(row.status, 'Failed');
  assert.match(row.step, /sonarqube/);
  const file = join(workspace(base, row.project), 'source', 'package.json');
  assert.equal(JSON.parse(readFileSync(file)).devDependencies.sample, '1.0.0');
});

test('real Node gate covers root-level code without using repository scripts', (t) => {
  const dir = fixture(t);
  const { root } = clone(dir);
  assert.equal(discover(root).length, 1);
  const run = commands(dir, 'nightshift-repo-' + 'a'.repeat(64));
  assert.match(run(root, ['run', 'test:coverage']), /pass 2/);
  assert.match(readFileSync(join(root, 'lcov.info'), 'utf8'), /index.js/);
  assert.throws(() => run(root, ['run', 'custom']), /quality gate/);
});

test('repository HTTP launches require trust and same origin; decisions are scoped', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'repo-api-'));
  const jobs = [];
  const server = dashboard(base, {
    repositories: true,
    launchProject: async (_, job) => jobs.push(job),
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    server.close();
    await once(server, 'close');
    rmSync(base, { recursive: true, force: true });
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const api = origin + '/api/repositories';
  const post = async (body, source = origin) =>
    (
      await fetch(api, {
        method: 'POST',
        headers: {
          Origin: source,
          'x-nightshift-repository': '1',
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
    ).status;
  assert.equal(await post(request, 'null'), 403);
  assert.equal(await post({ url }), 403);
  assert.equal(await post({ ...request, url: 'invalid' }), 400);
  assert.equal(await post({ ...request, url: 'x'.repeat(3000) }), 413);
  assert.equal(await post(request), 202);
  assert.equal(jobs.length, 1);
  await runProject(base, request, {
    clone,
    query: async () => ({ version: '1.0.0' }),
    run: install,
  });
  const [row] = await (await fetch(api)).json();
  const id = row.reviews[0].id;
  assert.equal(await post({ url: url + '2', id, decision: 'Approved' }), 400);
  assert.equal(await post({ url, id, decision: 'Approved' }), 202);
  assert.equal(jobs[1].review, true);
  assert.equal(await post({ url, id, decision: 'Rejected' }), 409);
  assert.deepEqual(await (await fetch(origin + '/api/reviews')).json(), []);
});
