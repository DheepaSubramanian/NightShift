import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
/** Read a bounded regular report file; missing files represent unfinished work. */
export function read(path) {
  if (!existsSync(path)) return "";
  const file = lstatSync(path);
  if (!file.isFile() || file.size > 4_000_000)
    throw new Error("Unsupported report");
  return readFileSync(path, "utf8");
}

/** Parse completed JSONL records without consuming a partially written final line. */
export function events(path) {
  const text = read(path);
  return text
    .split("\n")
    .slice(0, -1)
    .filter(Boolean)
    .map((line) => {
      const { timestamp, kind, step, nodeId, status } = JSON.parse(line);
      if (!Number.isFinite(Date.parse(timestamp)))
        throw new Error("Invalid time");
      return {
        time: timestamp,
        label: step ?? status ?? [kind, nodeId].filter(Boolean).join(" · "),
      };
    });
}

/** Summarize dependency versions and distinguish incomplete scans from failures. */
export function scan(dir, timeline) {
  const report = read(join(dir, "dependencies.json"));
  const agent = "Dependency Scanner";
  if (!report) {
    const failed = timeline.at(-1)?.label === "workflow.failed";
    return {
      agent,
      status: failed ? "Failed" : "Incomplete",
      summary: failed ? "Scan failed" : "Awaiting scan report",
    };
  }
  const { dependencies } = JSON.parse(report);
  const available = dependencies.filter(
    (row) => row.status === "update",
  ).length;
  const packages = dependencies.map(
    ({ name, installed, latest, status, issues, assessment }) => ({
      name,
      from: installed,
      to: latest,
      reason: [status, ...(issues ?? [])].join(" · ") + tirionNote(assessment),
    }),
  );
  return {
    agent,
    status: "Completed",
    summary: `${dependencies.length} checked · ${available} updates found`,
    packages,
  };
}

function tirionNote(note) {
  return note
    ? ` · Tirion ${note.risk ?? note.decision ?? note.cause}: ${note.reason}`
    : "";
}

/** Map the manager’s recorded decision to a dashboard status. */
export function outcome(status) {
  if (!status) return "Incomplete";
  if (status === "failed") return "Failed";
  if (status === "applied") return "Applied";
  if (status.startsWith("deferred")) return "Deferred";
  return "Completed";
}

/** Report promoted versions separately from eligible but unapplied changes. */
export function update(dir, timeline) {
  const {
    status,
    plan = [],
    apply,
  } = JSON.parse(read(join(dir, "decisions.json")) || "{}");
  const packages = plan.map(({ name, from, to, reason, recommendation }) => ({
    name,
    from,
    to,
    reason:
      (reason ??
        (status === "applied" ? "Applied" : "Eligible · not applied")) +
      tirionNote(recommendation),
  }));
  const labels = timeline.map((event) => event.label);
  const stage = labels.at(-2) ?? "startup";
  const passed =
    labels.includes("promote") ||
    [
      "applied",
      "validated: dry run",
      "no eligible updates; current versions validated",
    ].includes(status);
  const checks = {
    Tests: labels.includes("sonarqube") || passed ? "Passed" : "Not confirmed",
    SonarQube: passed ? "Passed" : "Not confirmed",
  };
  const changed =
    status === "applied" ? plan.filter((row) => !row.reason).length : 0;
  let summary = status || "Awaiting final report";
  if (status === "failed")
    summary = `Failed during ${stage} · inspect the local run log`;
  if (changed) summary = `${changed} dependencies updated locally`;
  return {
    agent: "Update Manager",
    status: outcome(status),
    summary,
    packages,
    changed,
    checks,
    mode: apply ? "Automatic" : "Dry run",
  };
}

/** Attach individual test outcomes to the reliability timeline. */
export function reliability(dir, timeline) {
  const agent = "Flaky Test Agent";
  const raw = read(join(dir, "reliability.json"));
  if (!raw) {
    const last = timeline.at(-1).label;
    return {
      agent,
      status: "Incomplete",
      summary: last,
      reliability: { findings: [], progress: last },
    };
  }
  const {
    status,
    summary,
    findings,
    total,
    count,
    repair,
    change,
    verified,
    fix,
  } = JSON.parse(raw);
  for (const row of findings) {
    timeline.push({
      time: timeline.at(-1).time,
      label: `${row.file}:${row.line} · ${row.name} · ${row.state} · ${row.outcomes.join(" / ")} ${row.errors.join(", ")}${tirionNote(row.diagnosis)}`,
    });
  }
  return {
    agent,
    status,
    summary,
    reliability: { total, count, findings, repair, change, verified, fix },
  };
}

/** Pair the repair and verification runs from one isolated demo. */
export function demoReport(root, id) {
  const reports = join(root, id, "reports");
  if (!existsSync(reports) || !lstatSync(reports).isDirectory()) return;
  const samples = readdirSync(reports, { withFileTypes: true })
    .filter((item) => item.isDirectory() && item.name.startsWith("flake-"))
    .map((item) => {
      const dir = join(reports, item.name);
      const steps = events(join(dir, "flake.jsonl"));
      if (!steps.length) return null;
      const result = reliability(dir, steps);
      return {
        id: item.name,
        time: steps.at(-1).time,
        status: result.status,
        ...result.reliability,
      };
    })
    .filter(Boolean)
    .sort((a, b) => a.time.localeCompare(b.time));
  const before = samples.find((sample) => sample.fix);
  if (!before) return;
  const after = samples.find(
    (sample) => sample.fix === false && sample.time > before.time,
  );
  return { id, time: after?.time ?? before.time, before, after };
}
