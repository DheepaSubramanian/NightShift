import { read, events, scan, outcome, update, reliability, demoReport } from './monitor.helpers.js';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

import { sessionSummary } from './session-summary.js';

const readers = {
  scan: ['events.jsonl', scan],
  update: ['manager.jsonl', update],
  flake: ['flake.jsonl', reliability],
};

/** Collect local reports without letting a damaged run hide the others. */
export function snapshot(root) {
  const runs = [];
  const warnings = [];
  const demos = [];
  for (const item of readdirSync(root, { withFileTypes: true })) {
    const id = item.name;
    const type = id.split('-')[0];
    if (!item.isDirectory()) continue;
    try {
      if (id.startsWith('demo-port-')) {
        const demo = demoReport(root, id);
        if (demo) demos.push(demo);
        continue;
      }
      if (!Object.hasOwn(readers, type)) continue;
      const dir = join(root, id);
      const [file, parse] = readers[type];
      const timeline = events(join(dir, file));
      if (!timeline.length) continue;
      const data = parse(dir, timeline);
      runs.push({ id, project: 'NightShift', time: timeline.at(-1).time, timeline, ...data });
    } catch {
      warnings.push(`Cannot read ${id}`);
    }
  }
  let nightly = [];
  try {
    nightly = events(join(root, 'nightly.jsonl')).slice(-10);
  } catch {
    warnings.push('Cannot read nightly history');
  }
  let session = null;
  try {
    session = sessionSummary(root, runs);
  } catch {
    warnings.push('Cannot read monitoring session');
  }
  return { runs, warnings, nightly, session, demos: demos.sort((a, b) => b.time.localeCompare(a.time)) };
}
