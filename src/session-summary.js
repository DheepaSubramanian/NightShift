import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { events, read } from './monitor.helpers.js';

function windowFrom(text) {
  const lines = text.split('\n').slice(0, -1);
  const start = lines.findLastIndex(line => line.includes('  Monitoring started;'));
  if (start < 0) return null;
  const entries = lines.slice(start).map(line => ({
    time: Date.parse(line.slice(0, 24)), label: line.slice(24).trim(),
  })).filter(entry => Number.isFinite(entry.time));
  if (!entries.length) return null;
  const from = entries[0].time;
  const end = entries.find(e => e.label.startsWith('Monitoring ended;'))?.time;
  const through = end ?? entries.reduce((last, e) => Math.max(last, e.time), from);
  return { from, end, through, entries: entries.filter(e => e.time >= from && e.time <= through) };
}

function latestWindow(root) {
  const windows = readdirSync(root, { withFileTypes: true })
    .filter(f => f.isFile() && /^watch-\d{8}\.log$/.test(f.name))
    .map(f => windowFrom(read(join(root, f.name))))
    .filter(Boolean);
  return windows.sort((a, b) => b.from - a.from)[0];
}

function localChanges(runs, nightly, within) {
  const managers = runs.filter(r => r.agent === 'Update Manager' && within(r.time));
  const packages = managers.filter(r => r.status === 'Applied')
    .flatMap(r => r.packages.filter(p => p.reason.startsWith('Applied')))
    .map(p => `${p.name} ${p.from} → ${p.to}`);
  const files = nightly.filter(e => within(e.time))
    .map(e => /^Code Organizer: Tirion comments applied to ([\w.-]+\.js)$/.exec(e.label)?.[1])
    .filter(Boolean);
  return { packages, files: [...new Set(files)], validated: managers.filter(r =>
    r.checks.Tests === 'Passed' && r.checks.SonarQube === 'Passed').length };
}

export function sessionSummary(root, runs) {
  const session = latestWindow(root);
  if (!session) return null;
  const { from, end, through, entries } = session;
  const within = time => Date.parse(time) >= from && Date.parse(time) <= through;
  const outcomes = entries.map(e => /^(.+) maintenance (Completed|Deferred|Failed)$/.exec(e.label)).filter(Boolean);
  const monitored = entries.map(e => /^(.+) local baseline recorded$/.exec(e.label)?.[1]).filter(Boolean);
  return {
    from, end, through, projects: [...new Set([...monitored, ...outcomes.map(m => m[1])])],
    completed: outcomes.filter(m => m[2] === 'Completed').length,
    failed: outcomes.filter(m => m[2] === 'Failed').length,
    deferred: outcomes.filter(m => m[2] === 'Deferred').length,
    recovery: entries.some(e => e.label.includes('recovery test | Recovery | Verified checkpoint loaded,')),
    ...localChanges(runs, events(join(root, 'nightly.jsonl')), within),
  };
}
