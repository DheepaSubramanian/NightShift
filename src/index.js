import { resolve } from 'node:path';
import { scan } from './workflow.js';

try {
  const root = resolve(process.env.TARGET_PROJECT_PATH || '.');
  const runs = resolve(process.env.RUNS_DIRECTORY || 'runs');
  const { path, dependencies } = await scan(root, runs);
  console.table(dependencies);
  console.log(`Report: ${path}`);
} catch (error) {
  console.error('Scan failed:', error.message);
  process.exitCode = 1;
}
