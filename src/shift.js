import { mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { activity } from "./shift-events.js";

const minute = 60_000;
const target = 360 * minute;

// Derive coverage from observed beats, never from a scheduled end time or historical agent events.
export function summarize(beats) {
  const events = [];
  let previous;
  let since;
  for (const { time, restart } of beats) {
    if (!Number.isSafeInteger(time) || time <= previous)
      throw new Error("Invalid monitor clock");
    const timestamp = new Date(time).toISOString();
    let label = "heartbeat";
    if (previous === undefined) label = "monitor started";
    else if (restart || time - previous > 2 * minute) {
      label = restart
        ? "monitor restarted after interruption"
        : "heartbeat gap detected";
      label += ` (${Math.floor((time - previous) / 1000)}s since last observation); coverage restarted`;
    }
    if (label !== "heartbeat") since = time;
    events.push({ timestamp, agent: "Monitor", label });
    previous = time;
  }
  const elapsed = previous === undefined ? 0 : previous - since;
  return { events, elapsed, since, end: previous, complete: elapsed >= target };
}

/** Tirion: Creates the directory if needed, writes and flushes the text to a temporary file, renames it to night-shift.log, and returns the log path. */
function publish(directory, text) {
  mkdirSync(directory, { recursive: true });
  const path = join(directory, "night-shift.log");
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, text, { flush: true, mode: 0o600 });
  renameSync(tmp, path);
  return path;
}

/** Tirion: Returns a single line containing the timestamp, agent, and label separated by two spaces. */
function formatEvent({ timestamp, agent, label }) {
  return `${timestamp}  ${agent}  ${label}`;
}

/** Tirion: Merges and sorts activity and heartbeat events, writes the full log and an optional monitoring report, and returns whether monitoring is complete. */
export function render(runs, beats, submission) {
  const window = summarize(beats);
  const { events, warnings } = activity(runs);
  const timeline = [...events, ...window.events].sort((a, b) =>
    a.timestamp.localeCompare(b.timestamp),
  );
  const lines = timeline.map(formatEvent);
  publish(runs, lines.join("\n") + "\n");
  if (submission) {
    const first = window.events[0]?.timestamp;
    const last = window.events.at(-1)?.timestamp;
    const selected = timeline.filter(
      (row) => row.timestamp >= first && row.timestamp <= last,
    );
    const work = events.some(
      (row) =>
        Date.parse(row.timestamp) >= window.since &&
        Date.parse(row.timestamp) <= window.end &&
        row.agent !== "Scheduler",
    );
    const header = [
      "NightShift | UTC | Sanitized observation log",
      `Monitoring: ${window.complete ? "6 hours observed" : "INCOMPLETE"} | ${Math.floor(window.elapsed / minute)} continuous minutes`,
      `Agent events in continuous interval: ${work ? "observed" : "none"} | unreadable records/files: ${warnings}`,
      "Heartbeats indicate monitor availability, not agent execution or successful checks.",
    ];
    publish(
      submission,
      [...header, ...selected.map(formatEvent), ""].join("\n"),
    );
  }
  return window.complete;
}

/** Tirion: Acquires an exclusive lock, initializes SQLite heartbeat storage, and returns methods to read history, record strictly increasing timestamps, manage sessions across restarts, and release resources. */
export function openMonitor(runs) {
  mkdirSync(runs, { recursive: true });
  const lock = new DatabaseSync(join(runs, "shift-lock.sqlite"));
  let db;
  try {
    lock.exec("BEGIN EXCLUSIVE");
    db = new DatabaseSync(join(runs, "shift.sqlite"));
    db.exec(
      "CREATE TABLE IF NOT EXISTS beats (id INTEGER PRIMARY KEY, session INTEGER, time INTEGER, restart INTEGER)",
    );
    let session = db
      .prepare("SELECT COALESCE(MAX(session), 1) AS id FROM beats")
      .get().id;
    const history = () =>
      db
        .prepare(
          "SELECT time, restart FROM beats WHERE session = ? ORDER BY id",
        )
        .all(session);
    let restart = true;
    return {
      history,
      observe(time) {
        const prior = history();
        if (restart && summarize(prior).complete) session++;
        if (prior.length && time <= prior.at(-1).time)
          throw new Error("Clock moved backwards");
        db.prepare("INSERT INTO beats(session,time,restart) VALUES(?,?,?)").run(
          session,
          time,
          Number(restart),
        );
        restart = false;
        return history();
      },
      close() {
        db.close();
        lock.close();
      },
    };
  } catch (error) {
    db?.close();
    lock.close();
    throw error;
  }
}

if (import.meta.main) {
  const runs = resolve(process.env.RUNS_DIRECTORY || "runs");
  const submission = resolve("submission");
  const monitor = openMonitor(runs);
  try {
    if (process.argv.includes("--export")) {
      render(runs, monitor.history(), submission);
    } else {
      console.log("Observing NightShift for six hours:", runs);
      while (true) {
        const beats = monitor.observe(Date.now());
        const complete = render(runs, beats, submission);
        if (complete) break;
        await delay(minute);
      }
    }
  } finally {
    monitor.close();
  }
}
