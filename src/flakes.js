import { mkdirSync, appendFileSync } from 'node:fs';
import { fingerprint, openRun, repetitions, save } from './flake-checkpoint.js';
import { join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
} from '@future-agi/omega-core';
import { classify, classifyRepository, probe } from './flake-probe.js';
import { verifyRepair } from './flake-repair.js';
import { progress } from './progress.js';

import { explainFlake } from './tirion-analysis.js';

/** Tirion: Compares repeated test results, optionally explains intermittent failures, and resumes saved progress or returns previously completed results. */
async function diagnose(samples, dir, ask, compare) {
  const provider = {
    id: 'local-flake-analysis',
    supports: ['text'],
    generate: async () => {
      const results = compare(samples);
      for (const row of results) {
        if (ask && row.state === 'flaky')
          row.diagnosis = explainFlake(row, ask);
      }
      return { content: JSON.stringify(results) };
    },
  };
  const agent = {
    id: 'flake-doctor',
    name: 'Flaky Test Agent',
    model: provider.id,
    instructions:
      'Compare repeated test outcomes and isolate intermittent failures.',
    tools: [],
  };
  const { workflow } = defineWorkflow({
    id: 'flaky-tests',
    name: 'Test reliability',
    steps: [
      inputStep(),
      agentStep('diagnose', agent, { input: 'Analyze repeated test samples' }),
      outputStep('final', { inputFrom: 'nodes.diagnose.content' }),
    ],
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
  });
  const store = progress(join(dir, 'diagnosis'));
  const checkpoint = store.load();
  if (checkpoint?.phase === 'finished')
    return JSON.parse(checkpoint.state.nodes.diagnose.content);
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [agent],
    onEvent: store.onEvent,
  });
  const input = { input: { attempts: samples.length } };
  const result = checkpoint
    ? await runner.resume(workflow, input, { checkpoint })
    : await runner.run(workflow, input);
  if (result.status !== 'succeeded') throw new Error('Omega diagnosis failed');
  return JSON.parse(result.output);
}

/** Tirion: Runs tests 2 to 20 times, checks for input changes, logs progress, summarizes unstable results, and optionally initiates repairs for intermittent failures. */
export async function checkFlakes(
  root,
  runs,
  {
    count = 3,
    mode = 'manual',
    fix = mode === 'nightly',
    run = probe,
    ask,
  } = {},
) {
  if (!Number.isInteger(count) || count < 2 || count > 20)
    throw new Error('Use 2 to 20 attempts');
  const key = fingerprint(root, count, fix, ask ? `${mode}:tirion` : mode);
  const dir = openRun(runs, key);
  const ensureCurrent = () => {
    if (fingerprint(root, count, fix, ask ? `${mode}:tirion` : mode) !== key)
      throw new Error('Test inputs changed; start a fresh run');
  };
  const report = {
    count,
    fix,
    status: 'Failed',
    findings: [],
    summary: 'Test agent did not finish',
  };
  const log = (step) =>
    appendFileSync(
      join(dir, 'flake.jsonl'),
      `${JSON.stringify({ timestamp: new Date().toISOString(), step })}\n`,
      { flush: true },
    );
  console.log('Reliability report:', dir);
  try {
    const samples = await repetitions({
      dir,
      count,
      log,
      run: () => {
        ensureCurrent();
        const rows = run(root);
        ensureCurrent();
        return rows;
      },
    });
    log('Compare outcomes');
    const results = await diagnose(
      samples,
      dir,
      ask,
      mode === 'repository' ? classifyRepository : classify,
    );
    report.total = results.length;
    report.findings = results.filter((row) => row.state !== 'stable');
    const flaky = report.findings.filter((row) => row.state === 'flaky').length;
    report.summary = `${results.length} tests × ${count} runs · ${flaky} flaky · ${report.findings.length - flaky} other issues`;
    for (const row of report.findings) {
      if (row.diagnosis) log(`Tirion diagnosis: ${row.diagnosis.cause}`);
    }
    if (fix && flaky) {
      ensureCurrent();
      report.repair = await verifyRepair(
        root,
        results,
        count,
        log,
        run,
        report,
        join(dir, 'verification'),
        ensureCurrent,
      );
      report.summary += ` · ${report.repair}`;
    }
    if (!report.findings.length || report.repair?.startsWith('Fixed:'))
      report.status = 'Completed';
    if (report.repair?.startsWith('Fixed:')) log('automatic repair verified');
    log(report.status);
    save(join(dir, 'reliability.json'), report);
    return report;
  } catch (error) {
    log('Interrupted · retry with the same options');
    throw error;
  }
}

if (import.meta.main) {
  const root = process.cwd();
  const work = join(root, '.update-work');
  mkdirSync(work, { recursive: true });
  const db = new DatabaseSync(join(work, 'manager.sqlite'));
  try {
    db.exec('BEGIN EXCLUSIVE');
    const report = await checkFlakes(
      root,
      resolve(process.env.RUNS_DIRECTORY || 'runs'),
      {
        count: Number(
          process.argv.find((arg) => arg.startsWith('--runs='))?.slice(7) ?? 3,
        ),
        fix: process.argv.includes('--fix'),
      },
    );
    console.log(report.summary);
    for (const row of report.findings)
      console.log(
        row.file,
        row.line,
        row.name,
        row.state,
        row.outcomes,
        row.errors,
      );
    if (report.status !== 'Completed') process.exitCode = 1;
  } finally {
    db.close();
  }
}
