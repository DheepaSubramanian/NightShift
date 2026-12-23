import { readdirSync } from "node:fs";
import { join } from "node:path";
import { read } from "./monitor.helpers.js";

// Never copy arbitrary log text, filenames, prompts, model reasons or identifiers into evidence.
const steps = new Set([
  "initialized",
  "started",
  "failed",
  "applied",
  "validated: dry run",
  "no eligible updates",
  "no eligible updates; validating current versions only",
  "no eligible updates; current versions validated",
  "scan",
  "review",
  "resolve",
  "install",
  "tree",
  "tests",
  "sonarqube",
  "promote",
  "rolled back interrupted promotion",
  "previous promotion committed",
  "Compare outcomes",
  "Completed",
  "Failed",
  "Interrupted · retry with the same options",
  "Checking source",
  "Preparing candidate",
  "Running tests",
  "Checking SonarQube",
  "Rechecking inputs",
  "Applying locally",
  "Applied",
  "workflow.started",
  "workflow.finished",
  "workflow.failed",
  "workflow.resumed",
  "workflow.checkpointed",
  "workflow.step.started",
  "workflow.step.finished",
  "workflow.step.failed",
  "checkpoint loaded",
  "automatic repair verified",
  "SonarQube gate passed",
]);
const sources = new Map([
  ["scan", ["events.jsonl", "Dependency Scanner"]],
  ["update", ["manager.jsonl", "Update Manager"]],
  ["flake", ["flake.jsonl", "Flaky Test Agent"]],
  ["beautify", ["events.jsonl", "Code Organizer"]],
  ["review", ["events.jsonl", "Review"]],
]);

/** Tirion: Returns recognized labels unchanged or groups them into standard categories, ignoring nonstrings and unrecognized labels. */
function classify(label) {
  if (typeof label !== "string") return;
  if (steps.has(label)) return label;
  if (
    /^(?:Resumed )?(?:Sample|Verify repair):? \d{1,2}\/\d{1,2}(?: saved)?$/.test(
      label,
    )
  )
    return label;
  if (
    /^Tirion (?:risk|diagnosis): (?:LOW|MEDIUM|HIGH|UNKNOWN|TIMING|SHARED_STATE|RESOURCE|OTHER|UNAVAILABLE)$/.test(
      label,
    )
  )
    return label;
  if (label.startsWith("deferred:")) return "deferred";
  if (label.startsWith("Paused:")) return "paused";
  if (label.startsWith("Code Organizer: preview failed"))
    return "organizer preview failed";
  if (label.startsWith("Code Organizer:")) return "organizer preview activity";
  if (!label.startsWith("Tirion:")) return;
  const outcome = label.split(" · ").at(-1);
  if (
    [
      "UPDATE",
      "DEFER",
      "UNAVAILABLE",
      "no confident fix",
      "unavailable or unsupported proposal",
    ].includes(outcome)
  )
    return `Tirion: ${outcome}`;
  if (outcome.startsWith("queued ")) return "Tirion: proposal queued";
  if (outcome.startsWith("existing ")) return "Tirion: existing proposal";
}

/** Tirion: Reads newline-terminated JSON records, appends recognized events with exact ISO timestamps and agent names, and counts processing errors as warnings. */
function collect(path, agent, output) {
  const records = read(path).split("\n").slice(0, -1);
  for (const line of records) {
    if (!line) continue;
    try {
      const { timestamp, step, status, kind } = JSON.parse(line);
      const label = classify(step ?? status ?? kind);
      if (label && new Date(timestamp).toISOString() === timestamp)
        output.events.push({ timestamp, agent, label });
    } catch {
      output.warnings++;
    }
  }
}

/** Tirion: Combines events from the nightly scheduler log and recognized run directories, returning the collected events and total warning count, including file loading errors. */
export function activity(runs) {
  const rows = { events: [], warnings: 0 };
  function load(path, agent) {
    try {
      collect(path, agent, rows);
    } catch {
      rows.warnings++;
    }
  }
  load(join(runs, "nightly.jsonl"), "Scheduler");
  for (const entry of readdirSync(runs, { withFileTypes: true })) {
    const source = sources.get(entry.name.split("-")[0]);
    if (!entry.isDirectory() || !source) continue;
    load(join(runs, entry.name, source[0]), source[1]);
  }
  return rows;
}
