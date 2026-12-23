import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openMonitor, render, summarize } from "../src/shift.js";

const minute = 60000;
const start = Date.parse("2026-01-01T00:00:00Z");
const beats = Array.from({ length: 361 }, (_, i) => ({
  time: start + i * minute,
}));
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "shift-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("six real hours require observations, not historical timestamps or an overnight gap", (t) => {
  const root = fixture(t);
  const out = join(root, "submission");
  assert.equal(summarize(beats.slice(0, -1)).complete, false);
  assert.equal(render(root, beats, out), true);
  assert.match(
    readFileSync(join(out, "night-shift.log"), "utf8"),
    /6 hours observed.*360 continuous minutes\nAgent events in continuous interval: none/,
  );
  const gap = summarize([beats[0], beats.at(-1)]);
  assert.equal(gap.elapsed, 0);
  assert.match(gap.events.at(-1).label, /gap detected/);
  assert.throws(() => summarize([beats[1], beats[0]]), /clock/);
});

test("monitor lock and persistent recovery preserve real observations without filling downtime", (t) => {
  const root = fixture(t);
  const first = openMonitor(root);
  try {
    assert.throws(() => openMonitor(root), /locked/);
    first.observe(start);
    first.observe(start + minute);
    assert.throws(() => first.observe(start), /backwards/);
  } finally {
    first.close();
  }
  const next = openMonitor(root);
  try {
    const state = summarize(next.observe(start + minute * 2));
    assert.equal(state.events.length, 3);
    assert.match(state.events.at(-1).label, /restarted after interruption/);
    assert.equal(state.elapsed, 0);
  } finally {
    next.close();
  }
});

test("export selects the observed window and only emits safe, actual event labels", (t) => {
  const root = fixture(t);
  const out = join(root, "submission");
  const add = (folder, file, steps) => {
    const dir = join(root, folder);
    mkdirSync(dir, { recursive: true });
    const rows = steps.map((step) =>
      JSON.stringify({
        timestamp: new Date(start + 1000).toISOString(),
        step,
        token: "private",
      }),
    );
    writeFileSync(join(dir, file), rows.join("\n") + '\n{bad}\n{"private":');
  };
  writeFileSync(
    join(root, "nightly.jsonl"),
    JSON.stringify({
      timestamp: new Date(start - minute).toISOString(),
      status: "initialized",
    }) + "\n",
  );
  add("demo-port-private", "events.jsonl", ["workflow.failed"]);
  add("scan-private", "events.jsonl", [
    "checkpoint loaded",
    "workflow.checkpointed",
  ]);
  add("review-private", "events.jsonl", ["Paused: private", "Applied"]);
  add("beautify-private", "events.jsonl", ["workflow.started"]);
  add("flake-private", "flake.jsonl", [
    "Resumed Verify repair: 1/3 saved",
    "Tirion diagnosis: RESOURCE",
    "Interrupted · retry with the same options",
  ]);
  add("update-private", "manager.jsonl", [
    "private",
    "Tirion: private · DEFER",
    "Tirion risk: HIGH",
    "SonarQube gate passed",
    "Tirion: private · queued private",
    "Tirion: private · existing private",
    "Code Organizer: preview failed for private",
    "Code Organizer: private",
    "deferred: private",
    "Tirion: private",
  ]);
  assert.equal(render(root, beats.slice(0, 2), out), false);
  const text = readFileSync(join(out, "night-shift.log"), "utf8");
  assert.match(text, /INCOMPLETE/);
  assert.match(text, /unreadable records\/files: 5/);
  assert.match(text, /Resumed Verify repair/);
  assert.match(text, /Tirion diagnosis: RESOURCE/);
  assert.match(text, /Tirion: DEFER/);
  assert.match(text, /SonarQube gate passed/);
  assert.match(text, /checkpoint loaded/);
  assert.doesNotMatch(text, /private|initialized|workflow.failed/);
  assert.match(
    readFileSync(join(root, "night-shift.log"), "utf8"),
    /initialized/,
  );
  render(root, beats.slice(0, 2), out);
  assert.equal(readFileSync(join(out, "night-shift.log"), "utf8"), text);
});
