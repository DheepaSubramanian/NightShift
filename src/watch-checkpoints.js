import { appendFileSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const agents = new Map([
  ['scan', 'Dependency Scanner'], ['update', 'Update Manager'],
  ['flake', 'Flaky Test Agent'], ['beautify', 'Code Organizer'], ['review', 'Review'],
]);
const kinds = new Set(['workflow.checkpointed', 'checkpoint loaded', 'workflow.resumed',
  'workflow.finished', 'workflow.failed', 'workflow.started']);

// Only visit run artifacts, never the managed source trees or dependency folders.
function* journals(dir, depth = 0) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const name = entry.name;
    const path = join(dir, name);
    if (entry.isFile() && ['events.jsonl', 'recovery.log', 'flake.jsonl', 'manager.jsonl', 'activity.jsonl'].includes(name))
      yield path;
    if (depth < 8 && entry.isDirectory() && /^(?:repositories|reports|diagnosis|verification|validation|[a-f0-9]{64}|(?:scan|review|update|flake|beautify|recovery)-[\w-]+)$/.test(name))
      yield* journals(path, depth + 1);
  }
}

/** Tirion: Returns recognized recovery messages or JSON event types with optional step and phase details, ignoring unrecognized events. */
function label(line, recovery) {
  if (recovery) {
    const message = line.slice(25);
    if (/^(?:(?:interrupt|resume) PID \d+ (?:lookup [\w@./-]+|exit (?:null|\d+) signal (?:null|SIG[A-Z]+))|Stopped with \d+ saved dependencies; restarting|Verified checkpoint loaded, \d+ remaining lookups, \d+ total, no repeats)$/.test(message))
      return message;
    return;
  }
  const event = JSON.parse(line);
  const kind = event.kind ?? event.step ?? event.status;
  if (['rolled back interrupted promotion', 'Recovered interrupted promotion', 'Interrupted · retry with the same options'].includes(kind)) return kind;
  if (/^Resumed (Sample|Verify repair): \d+\/\d+ saved$/.test(kind)) return kind;
  if (!kinds.has(kind)) return;
  const number = Number.isInteger(event.superstep) ? ` step=${event.superstep}` : '';
  const phase = /^[a-z_]+$/.test(event.phase ?? '') ? ` phase=${event.phase}` : '';
  return kind + number + phase;
}

/** Tirion: Builds a source description from the relative path, identifying the repository or NightShift, recovery tests, and the agent, defaulting to Recovery. */
function origin(root, path) {
  const parts = relative(root, path).split(sep);
  const run = parts.find(p => agents.has(p.split('-')[0]));
  const agent = agents.get(run?.split('-')[0]) ?? 'Recovery';
  const scope = parts[0] === 'repositories' ? `repository ${parts[1].slice(0, 12)}` : 'NightShift';
  const drill = parts.some(p => p.startsWith('recovery-')) ? ' recovery test' : '';
  return `${scope}${drill} | ${agent}`;
}

/** Tirion: Reads complete log lines and returns formatted records for unseen, recognized events within the inclusive time range, skipping malformed JSON. */
function collect(root, path, since, until, seen) {
  const recovery = path.endsWith('recovery.log');
  const records = [];
  const lines = readFileSync(path, 'utf8').split(/\r?\n/);
  lines.pop(); // A concurrent append can leave an incomplete last line.
  for (const [index, line] of lines.entries()) {
    const key = `[event:${relative(root, path).split(sep).join('/')}:${index + 1}]`;
    if (seen.has(key)) continue;
    try {
      const timestamp = recovery ? line.slice(0, 24) : JSON.parse(line).timestamp;
      const time = Date.parse(timestamp);
      if (!(time >= since && time <= until)) continue;
      const text = label(line, recovery);
      if (text) records.push(`${new Date(time).toISOString()}  ${origin(root, path)} | ${text} ${key}`);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return records;
}

/** Tirion: Validates the watch start time, gathers unseen events from relevant journals through the cutoff, appends them chronologically to the log, and returns their count. */
export function forward(root, log, until = Date.now()) {
  const history = readFileSync(log, 'utf8');
  const since = Date.parse(history.slice(0, 24));
  if (!Number.isFinite(since)) throw new Error('Invalid watch start');
  const seen = new Set(history.match(/\[event:[^\r\n\]]+\]/g));
  const rows = [];
  for (const path of journals(root)) {
    if (lstatSync(path).mtimeMs < since) continue;
    rows.push(...collect(root, path, since, until, seen));
  }
  rows.sort((a, b) => a.slice(0, 24).localeCompare(b.slice(0, 24)));
  if (rows.length) appendFileSync(log, rows.join('\n') + '\n', { flush: true });
  return rows.length;
}

if (import.meta.main) {
  const root = resolve(process.env.RUNS_DIRECTORY || 'runs');
  const [file, cutoff] = process.argv.slice(2);
  const end = Date.parse(cutoff);
  if (!/^watch-\d{8}\.log$/.test(file) || !Number.isFinite(end)) throw new Error('Expected watch log and cutoff');
  do {
    const count = forward(root, join(root, file), Math.min(Date.now(), end));
    if (count) console.log(`Forwarded ${count} events`);
    if (Date.now() >= end) break;
    await delay(Math.min(5000, end - Date.now()));
  } while (true);
}
