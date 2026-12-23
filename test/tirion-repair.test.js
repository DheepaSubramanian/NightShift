import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { askTirion, nightlyTestProposals } from "../src/tirion-repair.js";
import { assess } from "../src/tirion-analysis.js";

test("Tirion reads validated results and reports safe CLI failures", () => {
  const answer = { risk: "HIGH", reason: "Major upgrade" };
  const result = askTirion("public metadata", {}, (_, args, options) => {
    assert.equal(args[args.indexOf("--format") + 1], "result-json");
    assert.equal(args[args.indexOf("--deny-tool") + 1], "*");
    assert.equal(options.env.SONAR_TOKEN, undefined);
    return { status: 0, stdout: JSON.stringify({ exit_code: 0, structured_output: answer }) };
  });
  assert.deepEqual(result, answer);
  for (const [failure, expected] of [
    [{ status: 1, stderr: "no provider is configured: private" }, /No provider configured/],
    [{ status: 1, stderr: "private" }, /CLI failed/],
    [{ error: { code: "ENOENT" } }, /not found/],
    [{ error: { code: "ETIMEDOUT" } }, /timed out/],
    [{ status: 0, stdout: "private" }, /invalid JSON/],
    [{ status: 0, stdout: "{}" }, /validated structured response/],
  ]) {
    const row = assess({}, (input, schema) => askTirion(input, schema, () => failure));
    assert.equal(row.risk, "UNAVAILABLE");
    assert.match(row.reason, expected);
    assert.doesNotMatch(row.reason, /private/);
  }
});
import { reviewQueue } from "../src/reviews.js";
import { applyReview } from "../src/beautify.js";

const source = `import test from 'node:test';
import assert from 'node:assert/strict';
test('timing',async()=>{const n=Promise.resolve(1);assert.equal(n,1)});
// unrelated private text`;
const report = {
  status: "Failed",
  findings: [
    {
      file: "test/timing.test.js",
      line: 3,
      state: "flaky",
      errors: ["ERR_TEST_FAILURE"],
      outcomes: ["pass", "fail"],
    },
  ],
};
const patch = {
  reason: "Wait for the promise",
  original: "n=Promise",
  replacement: "n=await Promise",
};
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "tirion-review-"));
  for (const folder of ["src", "test", "node_modules"])
    mkdirSync(join(root, folder));
  for (const name of [
    "package.json",
    "package-lock.json",
    "sonar-project.properties",
  ])
    writeFileSync(join(root, name), '{"type":"module"}');
  const file = join(root, "test", "timing.test.js");
  writeFileSync(file, source);
  const runs = join(root, "runs");
  const queue = reviewQueue(runs);
  const old = process.env.NIGHTSHIFT_TIRION_CLI;
  delete process.env.NIGHTSHIFT_TIRION_CLI;
  t.after(() => {
    if (old !== undefined) process.env.NIGHTSHIFT_TIRION_CLI = old;
    queue.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, queue, runs, file };
}

test("Tirion receives one excerpt and approved repairs require staged validation", async (t) => {
  const { root, queue, runs, file } = fixture(t);
  let prompt;
  const diagnosed = structuredClone(report);
  diagnosed.findings[0].diagnosis = {
    cause: "TIMING",
    reason: "Possible race",
  };
  nightlyTestProposals(root, runs, diagnosed, (input) => {
    prompt = input;
    return patch;
  });
  assert.match(prompt, /ERR_TEST_FAILURE/);
  assert.match(prompt, /Possible race/);
  assert.doesNotMatch(prompt, /unrelated private text/);
  let repeated = false;
  nightlyTestProposals(root, runs, report, () => {
    repeated = true;
  });
  assert.equal(repeated, false);
  const [{ id, status }] = queue.list();
  assert.equal(status, "Pending");
  await assert.rejects(applyReview(root, queue, id), /not approved/);
  queue.decide(id, "Approved");
  await assert.rejects(
    applyReview(root, queue, id, (_, args) => {
      if (args[1] === "sonar") throw new Error("gate failed");
    }),
    /gate failed/,
  );
  assert.equal(readFileSync(file, "utf8"), source);
  const checks = [];
  await applyReview(root, queue, id, (_, args) => checks.push(args[1]));
  assert.deepEqual(checks, ["test:coverage", "sonar"]);
  assert.equal(
    readFileSync(file, "utf8"),
    source.replace(patch.original, patch.replacement),
  );
  assert.equal(queue.list()[0].status, "Applied");
});

test("provider errors, invalid patches and rejected suggestions never edit a test", (t) => {
  const { root, queue, runs, file } = fixture(t);
  for (const replacement of ["n=", "n=skip", "n=Promise"])
    nightlyTestProposals(root, runs, report, () => ({ ...patch, replacement }));
  nightlyTestProposals(root, runs, report, () => {
    throw new Error("unavailable");
  });
  assert.equal(queue.list().length, 0);
  nightlyTestProposals(root, runs, report, () => patch);
  queue.decide(queue.list()[0].id, "Rejected");
  nightlyTestProposals(root, runs, report, () => patch);
  assert.deepEqual(
    queue.list().map((row) => row.status),
    ["Rejected"],
  );
  assert.equal(readFileSync(file, "utf8"), source);
});
