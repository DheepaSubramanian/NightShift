import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { omegaDurableTaskScheduleDueState } from '@future-agi/omega-core';

/** Tirion: Returns the most recent 2:00 AM UTC at or before the given time as an ISO 8601 string. */
function latestNight(now) {
  const due = new Date(now);
  due.setUTCHours(2, 0, 0, 0);
  if (due > now) due.setUTCDate(due.getUTCDate() - 1);
  return due.toISOString();
}

// Called under the same exclusive SQLite lock as manual updates. Missed nights
// collapse into one scan of today's registry rather than replaying old updates.
export async function tick(runs, update, now = new Date()) {
  const file = join(runs, 'nightly.json');
  const dueAt = latestNight(now);
  const record = status => appendFileSync(join(runs, 'nightly.jsonl'),
    `${JSON.stringify({ timestamp: new Date().toISOString(), dueAt, status })}\n`, { flush: true });
  function save() {
    writeFileSync(`${file}.tmp`, JSON.stringify({ lastRunAt: dueAt }), { flush: true });
    renameSync(`${file}.tmp`, file);
  }
  if (!existsSync(file)) {
    save();
    record('initialized');
    return 'initialized';
  }
  const { lastRunAt } = JSON.parse(readFileSync(file, 'utf8'));
  if (!lastRunAt || latestNight(new Date(lastRunAt)) !== lastRunAt) throw new Error('Invalid nightly checkpoint');
  const schedule = { scheduleId: 'nightshift', taskId: 'update', cadence: 'daily', lastRunAt };
  if (!omegaDurableTaskScheduleDueState(schedule, now.toISOString()).due) return 'not due';
  record('started');
  try {
    const status = await update();
    if (status.startsWith('deferred')) {
      record(status);
      return status;
    }
    save();
    record(status);
    return status;
  } catch (error) {
    record('failed');
    throw error;
  }
}
