import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { once } from "node:events";
import { createServer } from "node:net";
import { checkFlakes } from "../src/flakes.js";
import { classify, probe } from "../src/flake-probe.js";
import { portRepair, verifyRepair } from "../src/flake-repair.js";
import { snapshot } from "../src/monitor.js";

const pass = {
  file: "test/network.test.js",
  name: "listener",
  line: 5,
  result: "pass",
};
const fail = { ...pass, result: "fail", code: "EADDRINUSE" };
const source = `import test from 'node:test';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import { createServer } from 'node:net';
test('listener', async t => {
  const server = createServer();
  server.listen(43123, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => server.close());
  assert.ok(server.address().port > 0);
});
`;

function fixture(t, content = source) {
  const root = mkdtempSync(join(tmpdir(), "nightshift-probe-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["test", "src", "node_modules"])
    mkdirSync(join(root, name));
  for (const name of [
    "package.json",
    "package-lock.json",
    "sonar-project.properties",
  ]) {
    writeFileSync(join(root, name), '{"type":"module"}');
  }
  writeFileSync(join(root, pass.file), content);
  return root;
}

test("compares identities across reordered results and separates skips, missing and persistent failures", () => {
  const other = { ...pass, name: "second" };
  const rows = classify([
    [pass, other],
    [other, fail],
  ]);
  assert.deepEqual(
    rows.map((row) => row.state),
    ["flaky", "stable"],
  );
  assert.equal(classify([[fail], [fail]])[0].state, "consistent failure");
  assert.equal(classify([[fail], []])[0].state, "inconclusive");
  assert.equal(
    classify([[pass], [{ ...fail, skipped: true }]])[0].state,
    "inconclusive",
  );
  assert.throws(() => classify([[pass, pass]]), /Ambiguous/);
});

test("hard process exit during sample three resumes Omega with the first two outcomes", async (t) => {
  const root = fixture(t);
  const runs = join(root, "runs");
  const moduleUrl = new URL("../src/flakes.js", import.meta.url).href;
  const worker = `
    import { checkFlakes } from '${moduleUrl}';
    let attempt = 0;
    await checkFlakes(process.cwd(), 'runs', { run() {
      attempt++;
      if (attempt === 3) process.exit(73);
      return [attempt === 1 ? ${JSON.stringify(fail)} : ${JSON.stringify(pass)}];
    } });`;
  const child = spawnSync(process.execPath, ["--input-type=module", "-"], {
    cwd: root,
    input: worker,
    encoding: "utf8",
    timeout: 60000,
  });
  assert.equal(child.status, 73, child.stderr);
  const [id] = readdirSync(runs);
  const checkpoint = JSON.parse(
    readFileSync(join(runs, id, "checkpoint.json")),
  );
  assert.deepEqual(checkpoint.nextNodeIds, ["run_3"]);
  assert.equal(snapshot(runs).runs[0].status, "Incomplete");
  let calls = 0;
  const report = await checkFlakes(root, runs, {
    run: () => {
      calls++;
      return [pass];
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(report.findings[0].outcomes, ["fail", "pass", "pass"]);
  assert.deepEqual(readdirSync(runs), [id]);
  assert.match(
    readFileSync(join(runs, id, "flake.jsonl"), "utf8"),
    /Resumed Sample: 2\/3 saved/,
  );
  await checkFlakes(root, runs, { run: () => [pass] });
  assert.equal(readdirSync(runs).length, 2);
});

test("an interrupted verification resumes without repeating detection or replacing the original early", async (t) => {
  const root = fixture(t);
  const runs = join(root, "runs");
  const samples = [[pass], [fail], [pass]];
  await assert.rejects(
    checkFlakes(root, runs, {
      count: 2,
      fix: true,
      run() {
        if (!samples.length) throw new Error("interrupted verification");
        return samples.shift();
      },
    }),
    /interrupted verification/,
  );
  assert.equal(readFileSync(join(root, pass.file), "utf8"), source);
  let calls = 0;
  const report = await checkFlakes(root, runs, {
    count: 2,
    fix: true,
    run(dir) {
      assert.notEqual(dir, root);
      calls++;
      return [pass];
    },
  });
  assert.equal(calls, 1);
  assert.equal(report.verified, 2);
  assert.equal(readdirSync(runs).length, 1);
});

test("changed inputs or run options do not reuse prior samples", async (t) => {
  const root = fixture(t);
  const runs = join(root, "runs");
  const interrupt = async (options) => {
    let calls = 0;
    await assert.rejects(
      checkFlakes(root, runs, {
        ...options,
        run() {
          if (++calls === 2) throw new Error("stopped");
          return [pass];
        },
      }),
      /stopped/,
    );
  };
  await interrupt({});
  await interrupt({ mode: "nightly" });
  await interrupt({ fix: true });
  await interrupt({ count: 4 });
  writeFileSync(join(root, pass.file), source + "\n");
  await interrupt({});
  writeFileSync(join(root, "package-lock.json"), '{"packages":{}}');
  await interrupt({});
  assert.equal(readdirSync(runs).length, 6);
});

test("nightly mode automatically repairs a real port collision and verifies in fresh processes", async (t) => {
  const blocker = createServer().listen(0, "127.0.0.1");
  await once(blocker, "listening");
  t.after(() => blocker.close());
  const original = source.replace("43123", String(blocker.address().port));
  const root = fixture(t, original);
  const runs = join(root, "runs");
  const failed = probe(root);
  assert.equal(failed[0].code, "EADDRINUSE");
  await new Promise((resolve) => blocker.close(resolve));
  const passed = probe(root);
  assert.equal(passed[0].result, "pass");
  const samples = [failed, passed];
  const report = await checkFlakes(root, runs, {
    count: 2,
    mode: "nightly",
    run: (dir) => samples.shift() ?? probe(dir),
  });
  assert.equal(report.fix, true);
  assert.equal(report.status, "Completed");
  assert.match(report.repair, /Fixed/);
  assert.equal(
    readFileSync(join(root, pass.file), "utf8"),
    source.replace("43123", "0"),
  );
  const [entry] = snapshot(runs).runs;
  assert.equal(entry.agent, "Flaky Test Agent");
  assert.equal(entry.reliability.verified, 2);
  assert.equal(entry.reliability.change.before, original.split("\n")[6].trim());
  assert.equal(
    entry.reliability.change.after,
    "server.listen(0, '127.0.0.1');",
  );
  assert.match(entry.timeline.at(-1).label, /fail \/ pass/);
});

test("Tirion diagnoses only mixed outcomes and cannot change the measured result", async (t) => {
  const root = fixture(t);
  const runs = join(root, "runs");
  const samples = [[pass], [fail]].map((rows) => [
    ...rows,
    { ...fail, name: "persistent" },
  ]);
  const prompts = [];
  const report = await checkFlakes(root, runs, {
    count: 2,
    mode: "nightly",
    fix: false,
    run: () => samples.shift(),
    ask(input) {
      prompts.push(input);
      return {
        cause: "RESOURCE",
        reason: "Check port occupancy",
        state: "stable",
      };
    },
  });
  assert.equal(prompts.length, 1);
  assert.match(prompts[0], /EADDRINUSE/);
  assert.doesNotMatch(prompts[0], /persistent|server.listen/);
  assert.equal(report.status, "Failed");
  assert.equal(report.findings[0].state, "flaky");
  assert.equal(report.findings[1].diagnosis, undefined);
  assert.match(
    snapshot(runs).runs[0].timeline.at(-2).label,
    /Tirion RESOURCE: Check port occupancy/,
  );
});

test("nightly repair reports unsupported intermittent errors without editing tests", async (t) => {
  const root = fixture(t);
  const samples = [[{ ...fail, code: "ERR_TEST_FAILURE" }], [pass]];
  const report = await checkFlakes(root, join(root, "runs"), {
    mode: "nightly",
    count: 2,
    run: () => samples.shift(),
    ask: () => {
      throw new Error("offline");
    },
  });
  assert.equal(report.fix, true);
  assert.equal(report.status, "Failed");
  assert.equal(report.findings[0].diagnosis.cause, "UNAVAILABLE");
  assert.match(report.repair, /no matching safe repair/);
  assert.equal(readFileSync(join(root, pass.file), "utf8"), source);
});

test("manual detection and failed candidate verification leave the original intact", async (t) => {
  const root = fixture(t);
  const samples = [[pass], [fail]];
  const report = await checkFlakes(root, join(root, "runs"), {
    count: 2,
    run: () => samples.shift(),
  });
  assert.equal(report.status, "Failed");
  assert.equal(report.repair, undefined);
  assert.match(
    await verifyRepair(
      root,
      report.findings,
      2,
      () => {},
      () => [fail],
    ),
    /failed validation/,
  );
  assert.equal(readFileSync(join(root, pass.file), "utf8"), source);
  const [issue] = report.findings;
  assert.equal(
    portRepair(source, { ...issue, errors: ["ERR_ASSERTION"] }),
    undefined,
  );
  assert.equal(
    portRepair(source.replace("server.address().port", "43123"), issue),
    undefined,
  );
  assert.equal(
    portRepair(source, { ...issue, state: "consistent failure" }),
    undefined,
  );
  await assert.rejects(checkFlakes(root, root, { count: 1 }), /2 to 20/);
});
