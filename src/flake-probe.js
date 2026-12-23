import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

/** Tirion: Runs Node.js tests with a custom reporter and returns parsed results, throwing an error if no tests exist, execution fails, or the exit status contradicts the report. */
export function probe(root, files = testFiles(root), environment = process.env) {
  if (!files.length) throw new Error('No test files found');
  const reporter = new URL('./flake-reporter.js', import.meta.url).href;
  const env = { ...environment };
  delete env.SONAR_TOKEN;
  delete env.NODE_TEST_CONTEXT;
  delete env.NODE_V8_COVERAGE;
  const run = spawnSync(process.execPath, ['--test', `--test-reporter=${reporter}`, ...files], {
    cwd: root, env, encoding: 'utf8', timeout: 180000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
  });
  if (run.error) throw run.error;
  if (!run.stdout.trim() || ![0, 1].includes(run.status)) throw new Error('Test runner did not complete');
  const rows = run.stdout.trim().split('\n').map(line => JSON.parse(line));
  const failed = rows.some(row => row.result === 'fail' && !row.skipped);
  if (failed !== (run.status === 1)) throw new Error('Test exit status disagrees with the report');
  return rows;
}

/** Tirion: Returns relative paths to regular files ending in .test.js directly inside the test directory. */
export function testFiles(root) {
  return readdirSync(join(root, 'test'), { withFileTypes: true })
    .filter(file => file.isFile() && file.name.endsWith('.test.js'))
    .map(file => join('test', file.name));
}

export const identity = row => JSON.stringify([row.file, row.line, row.name]);

// Parameterized cases may have the same file, line and title. Only accept a
// duplicate group as stable when every instance passes in every repetition.
export function classifyRepository(samples) {
  const batches = samples.map(rows => Object.groupBy(rows, identity));
  const keys = new Set(batches.flatMap(batch => Object.keys(batch)));
  const duplicates = new Set();
  const repeated = [];
  for (const key of keys) {
    const groups = batches.map(batch => batch[key] ?? []);
    const count = Math.max(...groups.map(group => group.length));
    if (count < 2) continue;
    duplicates.add(key);
    const outcomes = groups.map(group => {
      if (group.length !== count) return 'missing';
      if (group.some(row => row.skipped)) return 'skip';
      return group.every(row => row.result === 'pass') ? 'pass' : 'fail';
    });
    const {file,line,name} = groups.find(group => group.length)[0];
    const stable = outcomes.every(outcome => outcome === 'pass');
    for (let i = 1; i <= count; i++) repeated.push({file,line,name:`${name} [duplicate ${i}/${count}]`,outcomes,errors:stable ? [] : ['AMBIGUOUS_GROUP'],state:stable ? 'stable' : 'inconclusive'});
  }
  return [...classify(samples.map(rows => rows.filter(row => !duplicates.has(identity(row))))), ...repeated];
}

/** Tirion: Groups test results across runs, rejects duplicate identities, records failures, and classifies each test as stable, flaky, consistently failing, or inconclusive if skipped or missing. */
export function classify(samples) {
  const groups = new Map();
  for (const [index, rows] of samples.entries()) {
    const seen = new Set();
    for (const row of rows) {
      const id = identity(row);
      if (seen.has(id)) throw new Error('Ambiguous test identity; give duplicate tests unique names');
      seen.add(id);
      if (!groups.has(id)) groups.set(id, { file: row.file, line: row.line, name: row.name,
        outcomes: Array(samples.length).fill('missing'), errors: [] });
      const group = groups.get(id);
      group.outcomes[index] = row.skipped ? 'skip' : row.result;
      if (!row.skipped && row.result === 'fail') group.errors.push(row.code ?? row.failure ?? 'unknown');
    }
  }
  return Array.from(groups.values(), group => {
    const kinds = new Set(group.outcomes);
    let state = 'stable';
    if (kinds.has('missing') || kinds.has('skip')) state = 'inconclusive';
    else if (kinds.has('fail')) state = kinds.has('pass') ? 'flaky' : 'consistent failure';
    return { ...group, state };
  });
}
