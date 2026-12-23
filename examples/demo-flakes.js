import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const runs = join(root, 'runs');
mkdirSync(runs, { recursive: true });
const dir = mkdtempSync(join(runs, 'demo-port-'));
console.log('Isolated demonstration:', dir);
for (const folder of ['src', 'test', 'node_modules']) mkdirSync(join(dir, folder));
writeFileSync(join(dir, 'package.json'), JSON.stringify({ private: true, type: 'module' }));
writeFileSync(join(dir, 'package-lock.json'), '{"lockfileVersion":3,"packages":{}}');
writeFileSync(join(dir, 'sonar-project.properties'), '');
const reserve = createServer().listen(0, '127.0.0.1');
await once(reserve, 'listening');
const port = reserve.address().port;
await new Promise(resolve => reserve.close(resolve));
const original = readFileSync(new URL('flaky-port.test.js.txt', import.meta.url), 'utf8')
  .replace('listen(DEMO_PORT,', `listen(${port},`);
const file = join(dir, 'test', 'health.test.js');
writeFileSync(file, original);
const env = { ...process.env, RUNS_DIRECTORY: 'reports', NIGHTSHIFT_DEMO_PORT: String(port),
  NIGHTSHIFT_DEMO_MARKER: join(dir, 'busy-next') };
delete env.SONAR_TOKEN;
function agent(...args) {
  execFileSync(process.execPath, [join(root, 'src', 'flakes.js'), '--runs=4', ...args],
    { cwd: dir, env, stdio: 'inherit' });
  const reports = join(dir, 'reports');
  const last = readdirSync(reports).sort().at(-1);
  return JSON.parse(readFileSync(join(reports, last, 'reliability.json'), 'utf8'));
}
const repair = agent('--fix');
assert.deepEqual(repair.findings[0].outcomes, ['pass', 'fail', 'pass', 'fail']);
assert.deepEqual(repair.findings[0].errors, ['EADDRINUSE', 'EADDRINUSE']);
assert.match(repair.repair, /^Fixed:/);
assert.equal(readFileSync(file, 'utf8'), original.replace(`listen(${port},`, 'listen(0,'));
console.log(`Verified only the listener port changed: ${port} -> 0`);
const after = agent();
assert.equal(after.total, 1);
assert.deepEqual(after.findings, []);
console.log('PASS: the same alternating port conflict no longer breaks the test.');
