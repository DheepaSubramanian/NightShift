// Replay one historical finding without running the scheduler or applying patches.
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parse } from 'acorn';
import { askTirion, nightlyTestProposals } from '../src/tirion-repair.js';
import { reviewQueue } from '../src/reviews.js';

const root = process.cwd();
const runs = resolve(process.env.RUNS_DIRECTORY || 'runs');
const prefix = process.argv[2];
if (!/^flake-\d+$/.test(prefix ?? '')) throw new Error('Specify a flake-<timestamp> report prefix');
const matches = readdirSync(runs).filter((name) => name.startsWith(`${prefix}-`));
if (matches.length !== 1) throw new Error('Expected exactly one matching report');
const report = JSON.parse(readFileSync(join(runs, matches[0], 'reliability.json'), 'utf8'));
const findings = report.findings.filter((row) => row.state === 'flaky');
if (report.status !== 'Failed' || findings.length !== 1)
  throw new Error('Expected one unresolved flaky test');
const [issue] = findings;
if (!/^test\/[\w-][\w.-]*\.test\.js$/.test(issue.file)) throw new Error('Unsupported test path');
const source = readFileSync(join(root, issue.file), 'utf8');
const ast = parse(source, { ecmaVersion: 'latest', sourceType: 'module', locations: true });
const tests = ast.body.filter(
  ({ expression }) =>
    expression?.callee?.name === 'test' && expression.arguments[0]?.value === issue.name,
);
if (tests.length !== 1) throw new Error('No unique current test with the recorded name');
issue.line = tests[0].loc.start.line;
console.log(`Historical finding: ${issue.file}:${issue.line} · ${issue.name}`);
let failure;
let declined = false;
nightlyTestProposals(root, runs, report, (input) => {
  try {
    const patch = askTirion(input);
    declined = !patch.original && !patch.replacement;
    return patch;
  } catch (error) {
    failure = error;
    throw error;
  }
});
if (failure) throw failure;
const queue = reviewQueue(runs);
try {
  const row = queue
    .list()
    .find(
      ({ proposal: p }) =>
        p.kind === 'tirion' &&
        p.file === issue.file &&
        p.line === issue.line &&
        p.files[0].before === source,
    );
  if (!row)
    throw new Error(
      declined
        ? 'Tirion declined: insufficient evidence'
        : 'No valid patch queued; check runs/nightly.jsonl',
    );
  console.log(`Tirion Test Repair: ${row.status} · ${row.id}`);
} finally {
  queue.close();
}
