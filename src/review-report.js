import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { events, read } from './monitor.helpers.js';

/** Tirion: Records valid test pass counts and line coverage percentages for the specified attempt or the only matching attempt if none is specified. */
function validation(dir, checks) {
  const key = read(join(dir, 'candidate.txt')).trim();
  // Older jobs have no pointer. Never guess between multiple attempts.
  const keys = key ? [key] : readdirSync(dir).filter((name) => /^[a-f0-9]{64}$/.test(name));
  if (keys.length !== 1 || !/^[a-f0-9]{64}$/.test(keys[0])) return;
  const state = join(dir, keys[0]);
  const count = read(join(state, 'tests.txt'));
  if (/^\d+\/\d+$/.test(count)) checks.Tests = `${count} passed`;
  const report = read(join(state, 'lcov.info'));
  const sum = (prefix) =>
    report
      .split('\n')
      .filter((line) => line.startsWith(prefix))
      .reduce((n, line) => n + Number(line.slice(3)), 0);
  const total = sum('LF:');
  const hit = sum('LH:');
  if (total > 0 && hit >= 0 && hit <= total)
    checks['Line coverage'] = `${((100 * hit) / total).toFixed(2)}%`;
}

/** Tirion: Returns non-approved statuses unchanged and reports approved items as Paused, Running, or Queued based on their pause flag and stage. */
function reviewStatus(row) {
  if (row.status !== 'Approved') return row.status;
  if (row.paused) return 'Paused';
  return row.stage && row.stage !== 'Queued' ? 'Running' : 'Queued';
}

// One entry per proposal, including retries. Keep source previews out of /api/runs.
export function reviewRun(root, row, warnings) {
  const id = `review-${row.id}`;
  const status = reviewStatus(row);
  const timeline = [{ time: row.created, label: 'Preview ready' }];
  if (row.decided)
    timeline.push({ time: row.decided, label: status === 'Rejected' ? 'Rejected' : 'Approved' });
  const checks = {};
  if (status === 'Applied') {
    checks.Tests = 'Passed';
    checks.SonarQube = 'Passed';
  }
  try {
    const dir = join(root, id);
    timeline.push(...events(join(dir, 'events.jsonl')));
    if (status === 'Applied' && timeline.length > 2) validation(dir, checks);
  } catch {
    warnings.push(`Cannot read validation details for ${id}`);
  }
  const time = row.applied ?? row.updated ?? row.decided ?? row.created;
  const label = row.status === 'Approved' ? row.stage || status : status;
  if (timeline.at(-1).label !== label && status !== 'Pending') timeline.push({ time, label });
  return {
    id,
    agent: row.proposal.kind === 'tirion' ? 'Tirion Test Repair' : 'Code Organizer',
    project: 'NightShift',
    time,
    status,
    checks,
    timeline,
    summary: `${row.proposal.file} · ${label}`,
    mode: 'Human review',
  };
}
