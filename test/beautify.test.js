import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { organize } from '../src/organize.js';
import { tick } from '../src/schedule.js';
import { applyReview, nightlyPreviews, processNext, propose } from '../src/beautify.js';
import { reviewQueue } from '../src/reviews.js';
import { dashboard } from '../src/dashboard.js';

const original = `function trimName(n){return n.trim()}
;
function formatName(n){return trimName(n).toUpperCase()}
export function greet(n){return 'Hello '+formatName(n)}`;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'organizer-'));
  for (const name of ['src', 'test', 'node_modules', '.update-work']) mkdirSync(join(root, name));
  for (const name of ['package.json', 'package-lock.json', 'sonar-project.properties']) {
    writeFileSync(join(root, name), '{"type":"module"}');
  }
  const file = join(root, 'src', 'greet.js');
  writeFileSync(file, original);
  const runs = join(root, 'runs');
  const queue = reviewQueue(runs);
  t.after(() => {
    queue.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, file, runs, queue };
}

test('automatic comments preserve formatting and leave only helper extraction for review', async t => {
  const { root, file, runs, queue } = fixture(t);
  const legacy = queue.add(await organize('greet.js', original));
  const other = join(root, 'src', 'other.js');
  const text = '/** Keep */\r\nfunction yes(){}\r\nexport function no(){return false}\r\n';
  writeFileSync(other, text);
  queue.add(await organize('other.js', text));
  const ask = input => ({ comments: input.includes('trimName') ? ['Trim.', 'Normalize.', 'Greet.'] : ['Return false.'] });
  assert.match(await nightlyPreviews(root, runs, ask), /2 files updated, 0 skipped/);
  assert.equal(readFileSync(other, 'utf8'), text.replace('export', '/** Tirion: Return false. */\r\nexport'));
  const annotated = readFileSync(file, 'utf8');
  assert.equal(annotated.replaceAll(/\/\*\* Tirion: \w+\. \*\/\n/g, ''), original);
  assert.equal(queue.decide(legacy, 'Approved'), false);
  assert.equal(queue.list().length, 1);
  const [row] = queue.list();
  assert.equal(row.status, 'Pending');
  assert.equal(row.proposal.files[1].before, annotated);
  assert.match(row.proposal.files[0].after, /Tirion: Trim/);
  assert.equal(existsSync(join(root, 'src', 'greet.helpers.js')), false);
  assert.match(await nightlyPreviews(root, runs, assert.fail), /0 files updated, 0 skipped/);
  queue.decide(row.id, 'Approved');
  const checks = [];
  await applyReview(root, queue, row.id, (_, args) => checks.push(args[1]));
  assert.deepEqual(checks, ['test:coverage', 'sonar']);
});

test('invalid comments, unavailable AI and stale inputs never overwrite code', async t => {
  const { root, file, runs, queue } = fixture(t);
  const text = 'export function no(){return false}';
  writeFileSync(file, text);
  for (const comments of [[], ['*/ throw Error(); /*'], ['a\nb'], ['@ts-ignore'], ['x'.repeat(241)], [null]]) {
    assert.match(await nightlyPreviews(root, runs, () => ({ comments })), /1 skipped/);
    assert.equal(readFileSync(file, 'utf8'), text);
  }
  await nightlyPreviews(root, runs, () => { throw new Error('offline'); });
  await nightlyPreviews(root, runs);
  assert.equal(queue.list().length, 0);
  assert.equal(readFileSync(file, 'utf8'), text);
  await nightlyPreviews(root, runs, () => {
    writeFileSync(file, '// user edit');
    return { comments: ['Return false.'] };
  });
  assert.equal(readFileSync(file, 'utf8'), '// user edit');
});

test('due nights queue previews without editing, duplicating or reopening decisions', async (t) => {
  const { root, file, runs, queue } = fixture(t);
  writeFileSync(join(root, 'src', 'bad.js'), 'function broken(');
  writeFileSync(join(root, 'src', 'other.helpers.js'), original);
  const night = (date) => tick(runs, () => nightlyPreviews(root, runs), new Date(date));
  assert.equal(await night('2026-12-21T02:00Z'), 'initialized');
  assert.equal(queue.list().length, 0);
  assert.match(await night('2026-12-22T02:00Z'), /2 modules checked, 1 previews failed/);
  const [row] = queue.list();
  assert.equal(row.status, 'Pending');
  assert.equal(row.proposal.file, 'greet.js');
  assert.equal(await night('2026-12-22T03:00Z'), 'not due');
  await night('2026-12-23T02:00Z');
  assert.equal(queue.list().length, 1);
  queue.decide(row.id, 'Rejected');
  await night('2026-12-24T02:00Z');
  assert.deepEqual(
    queue.list().map((item) => item.status),
    ['Rejected'],
  );
  assert.equal(readFileSync(file, 'utf8'), original);
  assert.equal(existsSync(join(root, 'src', 'greet.helpers.js')), false);
  assert.match(readFileSync(join(runs, 'nightly.jsonl'), 'utf8'), /preview failed for bad.js/);
});

test('Omega preview leaves source alone and only approved verified changes install', async (t) => {
  const { root, file, runs, queue } = fixture(t);
  const id = await propose(root, 'greet.js', runs, queue);
  assert.equal(readFileSync(file, 'utf8'), original);
  await assert.rejects(applyReview(root, queue, id), /not approved/);
  const [{ proposal }] = queue.list();
  assert.deepEqual(proposal.moved, ['trimName', 'formatName']);
  assert.equal(proposal.documented.length, 0);
  assert.equal(queue.add(proposal), id);
  assert.equal(queue.decide(id, 'Approved'), true);
  assert.equal(queue.decide(id, 'Rejected'), false);
  const checks = [];
  await assert.rejects(
    applyReview(root, queue, id, () => {
      throw new Error('gate failed');
    }),
    /gate failed/,
  );
  assert.equal(readFileSync(file, 'utf8'), original);
  await applyReview(root, queue, id, (dir, args) => {
    assert.notEqual(root, dir);
    checks.push(args[1]);
  });
  assert.deepEqual(checks, ['test:coverage', 'sonar']);
  const module = await import(pathToFileURL(file));
  assert.equal(module.greet('  lia '), 'Hello LIA');
  assert.deepEqual(Object.keys(module), ['greet']);
  assert.equal(queue.list()[0].status, 'Applied');
  await assert.rejects(applyReview(root, queue, id), /not approved/);
});

for (const changed of [false, true]) {
  test(`restart after Sonar failure with changed inputs: ${changed}`, async (t) => {
    const { root, file, runs, queue } = fixture(t);
    const id = await propose(root, 'greet.js', runs, queue);
    assert.equal(await propose(root, 'greet.js', runs, queue), id);
    queue.decide(id, 'Approved');
    const calls = [];
    function check(dir, args) {
      calls.push(args[1]);
      if (args[1] === 'test:coverage') {
        writeFileSync(join(dir, 'lcov.info'), 'SF:src/greet.js\nLH:3\nLF:4\n');
        return 'ℹ tests 10\nℹ pass 10\n';
      }
      if (calls.length === 2) throw new Error('Sonar unavailable');
    }
    await assert.rejects(processNext(root, queue, check), /Sonar unavailable/);
    assert.equal(readFileSync(file, 'utf8'), original);
    const reopened = reviewQueue(runs);
    const server = dashboard(runs).listen(0, '127.0.0.1');
    await once(server, 'listening');
    async function activity() {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/api/runs`);
      const data = await response.json();
      assert.equal(data.runs.length, 1);
      assert.equal(data.runs[0].agent, 'Code Organizer');
      assert.equal(data.runs[0].id, `review-${id}`);
      assert.ok(!JSON.stringify(data).includes('trimName'));
      return data.runs[0];
    }
    try {
      assert.equal((await activity()).status, 'Paused');
      await processNext(root, reopened, check);
      assert.equal(calls.length, 2);
      assert.equal(reopened.retry(id), true);
      if (changed) writeFileSync(join(root, 'test', 'more.js'), '// new test');
      await processNext(root, reopened, check);
      assert.deepEqual(calls.slice(2), changed ? ['test:coverage', 'sonar'] : ['sonar']);
      assert.equal(queue.list()[0].status, 'Applied');
      const review = await activity();
      assert.equal(review.status, 'Applied');
      assert.equal(review.time, queue.list()[0].applied);
      assert.deepEqual(review.checks, {
        Tests: '10/10 passed',
        SonarQube: 'Passed',
        'Line coverage': '75.00%',
      });
      assert.equal(review.timeline.at(-1).label, 'Applied');
    } finally {
      server.close();
      await once(server, 'close');
      reopened.close();
    }
  });
}

for (const complete of [false, true]) {
  test(`recover interrupted installation, entry replaced: ${complete}`, async (t) => {
    const { root, file, queue } = fixture(t);
    const proposal = await organize('greet.js', original);
    const id = queue.add(proposal);
    queue.decide(id, 'Approved');
    const dir = join(root, '.update-work', `review-${id}`);
    mkdirSync(dir);
    writeFileSync(join(dir, 'installing'), 'installing');
    writeFileSync(join(root, 'src', 'greet.helpers.js'), proposal.files[0].after);
    if (complete) writeFileSync(file, proposal.files[1].after);
    const calls = [];
    await processNext(root, queue, (_, args) => calls.push(args[1]));
    assert.deepEqual(calls, complete ? [] : ['test:coverage', 'sonar']);
    assert.equal(queue.list()[0].status, 'Applied');
    assert.equal(readFileSync(file, 'utf8'), proposal.files[1].after);
  });
}

test('stale source and competing helper files block approved proposals', async (t) => {
  const { root, file, queue } = fixture(t);
  const id = queue.add(await organize('greet.js', original));
  queue.decide(id, 'Approved');
  writeFileSync(file, '// user edit');
  await assert.rejects(applyReview(root, queue, id), /Stale/);
  writeFileSync(file, original);
  await assert.rejects(
    applyReview(root, queue, id, () => writeFileSync(file, '// changed during checks')),
    /Stale/,
  );
  assert.equal(readFileSync(file, 'utf8'), '// changed during checks');
  const helper = join(root, 'src', 'greet.helpers.js');
  assert.equal(existsSync(helper), false);
  writeFileSync(file, original);
  writeFileSync(helper, '// mine');
  await assert.rejects(applyReview(root, queue, id), /Stale/);
});

test('preserves existing comments, module state, side effects and external dependencies', async () => {
  for (const prefix of [
    '/** Keep me */\n',
    'const n = 4;\n',
    'console.log(1);\n',
    "import './setup.js';\n",
  ]) {
    const plan = await organize('file.js', prefix + original);
    assert.deepEqual(plan.moved, []);
    assert.ok(plan.files[0].after.includes(prefix.trim()));
  }
  const formatted = await organize('file.js', original, false);
  assert.equal(formatted.files.length, 1);
  await assert.rejects(organize('bad.js', 'export function broken('), SyntaxError);
});

test('dashboard decisions require same origin and cannot be reversed or applied through HTTP', async (t) => {
  const { runs, queue, root, file } = fixture(t);
  const id = queue.add(await organize('greet.js', original));
  const server = dashboard(runs).listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${server.address().port}`;
  const post = (action, origin = url) =>
    fetch(`${url}/api/reviews/${id}/${action}`, {
      method: 'POST',
      headers: { origin, 'x-nightshift-review': '1' },
    });
  try {
    const rows = await (await fetch(`${url}/api/reviews`)).json();
    assert.equal(rows[0].status, 'Pending');
    assert.equal((await post('Approved', 'null')).status, 403);
    assert.equal((await post('Rejected')).status, 204);
    assert.equal((await post('Approved')).status, 409);
    assert.equal((await post('Applied')).status, 405);
    await assert.rejects(applyReview(root, queue, id), /not approved/);
    assert.equal(readFileSync(file, 'utf8'), original);
  } finally {
    server.close();
    await once(server, 'close');
  }
});
