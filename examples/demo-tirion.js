import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkFlakes } from '../src/flakes.js';
import { nightlyTestProposals } from '../src/tirion-repair.js';
import { reviewQueue } from '../src/reviews.js';
import { dashboard } from '../src/dashboard.js';

const runs = join(process.cwd(), 'runs');
mkdirSync(runs, { recursive: true });
const root = mkdtempSync(join(runs, 'demo-tirion-'));
const reports = join(root, 'reports');
for (const folder of ['src', 'test', 'node_modules']) mkdirSync(join(root, folder));
writeFileSync(join(root, 'package.json'), '{"type":"module","private":true}');
writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
writeFileSync(join(root, 'sonar-project.properties'), '');
const file = join(root, 'test', 'async-demo.test.js');
const source = `import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, writeFileSync } from 'node:fs';
test('demo: cache hit versus delayed load', async () => {
  const delayed = existsSync('cache-miss');
  writeFileSync('cache-miss', '1');
  let loaded = false;
  async function load() {
    if (delayed) await Promise.resolve();
    loaded = true;
  }
  load();
  assert.equal(loaded, true);
});
`;
writeFileSync(file, source);
console.log('Isolated demo:', root);
const report = await checkFlakes(root, reports, { count: 2, mode: 'nightly' });
assert.deepEqual(report.findings[0].outcomes, ['pass', 'fail']);
console.log(report.summary);
nightlyTestProposals(root, reports, report);
const queue = reviewQueue(reports);
try {
  const [row] = queue.list();
  assert.equal(row?.status, 'Pending', 'No pending suggestion; check the demo reports/nightly.jsonl');
  assert.equal(row.proposal.kind, 'tirion');
  assert.equal(readFileSync(file, 'utf8'), source);
  console.log('Pending:', row.id);
} finally {
  queue.close();
}
// Never start an application worker for the demo queue.
const server = dashboard(reports, { autoApply: false });
server.listen(0, '127.0.0.1', () => console.log(`http://127.0.0.1:${server.address().port}`));
setTimeout(() => server.close(), 180000);
