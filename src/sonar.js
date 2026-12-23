import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

if (!process.env.SONAR_HOST_URL || !process.env.SONAR_TOKEN?.trim()) {
  throw new Error('Set SONAR_HOST_URL and SONAR_TOKEN before analysis');
}
if (!/^SF:/m.test(readFileSync('lcov.info', 'utf8'))) {
  throw new Error('Missing coverage data; run npm run test:coverage first');
}
const scanner = join(homedir(), '.nightshift-sonar-tools', 'node_modules', '@sonar', 'scan', 'bin', 'sonar-scanner.js');
if (!existsSync(scanner)) throw new Error('Install @sonar/scan in ~/.nightshift-sonar-tools');
const args = [scanner, '-Dsonar.javascript.lcov.reportPaths=lcov.info', '-Dsonar.qualitygate.wait=true'];
// Staged source is under the Git-ignored .update-work directory.
if (process.env.NIGHTSHIFT_STAGED === '1') args.push('-Dsonar.scm.exclusions.disabled=true');
const key = process.argv[2];
if (key?.startsWith('nightshift-repo-')) {
  if (!/^nightshift-repo-[a-f0-9]{64}$/.test(key)) throw new Error('Invalid project key');
  args.push(`-Dsonar.projectKey=${key}`, '-Dsonar.sources=.', '-Dsonar.exclusions=node_modules/**,.git/**,.update-work/**,coverage/**,lcov.info');
}
execFileSync(process.execPath, args, { stdio: 'inherit' });
