import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  checkout,
  childEnvironment,
  projectName,
  record,
  workspace,
} from './repository.js';
import { commands, discover, npmPath, prepare } from './repository-checks.js';
import { projectInputs } from './project-files.js';
import { recover } from './transaction.js';
import { scan } from './workflow.js';
import { evaluate } from './manager.js';
import { stage } from './stage.js';
import { checkFlakes } from './flakes.js';
import { probe } from './flake-probe.js';
import { nightlyPreviews, processNext } from './beautify.js';
import { reviewQueue } from './reviews.js';
import { askTirion, nightlyTestProposals } from './tirion-repair.js';

/** Tirion: Clones and prepares the project if the checkout is missing, saves its revision, and returns the stored revision. */
function setup(dir, root, project, run, clone) {
  const file = join(dir, 'revision');
  if (!existsSync(root)) {
    const source = clone(dir, project);
    prepare(source.root, run);
    writeFileSync(file, source.revision, { flush: true });
    renameSync(source.root, root);
  }
  return readFileSync(file, 'utf8');
}

/** Tirion: Processes approved, unpaused reviews one at a time and always closes the queue, even if processing fails. */
async function reviews(root, runs, run) {
  const queue = reviewQueue(runs);
  try {
    while (queue.list().some((r) => r.status === 'Approved' && !r.paused)) {
      await processNext(root, queue, run, [
        ...projectInputs(root),
        'node_modules',
      ]);
    }
  } finally {
    queue.close();
  }
}

/** Tirion: Previews eligible code organization changes, evaluates dependency updates, checks for flaky tests, and defers updates when tests or SonarQube configuration are missing or tests fail. */
async function maintenance(job, options) {
  const { root, runs, dir, state, step, run } = job;
  const ask =
    state.ai && process.env.NIGHTSHIFT_TIRION_CLI !== 'off'
      ? askTirion
      : undefined;
  const files = discover(root);
  const probeEnv = childEnvironment(dir);
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  if (pkg.type === 'module' && existsSync(join(root, 'src'))) {
    state.organizer = 'Checking JavaScript modules under src/…';
    step('Code Organizer');
    state.organizer = await nightlyPreviews(root, runs, ask);
  } else {
    state.organizer = 'Requires ES modules under src/';
  }
  step('Dependency Scanner');
  const { dependencies } = await scan(root, runs, options.query, ask);
  step('Update Manager');
  const update = mkdtempSync(join(runs, `update-${Date.now()}-`));
  const plan = await evaluate(dependencies, update, ask);
  state.plan = plan.map((item, i) => ({
    ...item,
    assessment: dependencies[i].assessment,
  }));
  const batch = plan.filter((item) => !item.reason);
  state.update = batch.length ? 'pending validation' : 'no eligible updates';
  if (files.length) {
    step('Flaky Test Agent');
    const report = await checkFlakes(root, runs, {
      mode: 'repository',
      fix: false,
      ask,
      run: () => probe(root, files, probeEnv),
    });
    state.tests = report.summary;
    state.findings = report.findings;
    if (ask) nightlyTestProposals(root, runs, report);
    if (report.status !== 'Completed') state.status = 'Failed';
  } else state.tests = 'No supported Node tests';
  if (batch.length) {
    if (!files.length || state.status === 'Failed')
      state.update = 'deferred: tests not green';
    else if (!process.env.SONAR_TOKEN || !process.env.SONAR_HOST_URL)
      state.update = 'deferred: missing SonarQube configuration';
    else {
      step('Staging dependencies');
      for (const name of ['committed', 'candidate'])
        rmSync(join(root, '.update-work', name), {
          recursive: true,
          force: true,
        });
      state.update = stage(root, batch, true, step, run, true);
    }
  }
  writeFileSync(
    join(update, 'decisions.json'),
    JSON.stringify({ plan: state.plan, status: state.update, apply: true }),
    { flush: true },
  );
  if (state.status === 'Failed') return;
  state.status =
    !files.length || state.update.startsWith('deferred')
      ? 'Deferred'
      : 'Completed';
}

/** Tirion: Requires a trusted project, locks its workspace, prepares or recovers the checkout, runs maintenance unless reviewing, processes approved proposals, and records progress and failures. */
export async function runProject(base, request, options = {}) {
  const project = projectName(request.url);
  if (request.trusted !== true) throw new Error('Trust required');
  const dir = workspace(base, project);
  const root = join(dir, 'source');
  const runs = join(dir, 'reports');
  mkdirSync(runs, { recursive: true });
  process.env.npm_execpath ??= npmPath();
  const guard = new DatabaseSync(join(dir, 'worker.sqlite'));
  const key = `nightshift-repo-${basename(dir)}`;
  const run = options.run ?? commands(dir, key);
  const state = {
    project,
    key,
    ai: request.ai === true,
    nightly: request.nightly === true,
    status: 'Running',
  };
  function step(label) {
    state.step = label;
    record(dir, state);
    appendFileSync(
      join(runs, 'activity.jsonl'),
      JSON.stringify({
        timestamp: new Date().toISOString(),
        step: label,
        status: state.status,
      }) + '\n',
      { flush: true },
    );
  }
  try {
    guard.exec('BEGIN EXCLUSIVE');
    if (request.review) {
      if (!existsSync(root)) throw new Error('Missing checkout');
      Object.assign(
        state,
        JSON.parse(readFileSync(join(dir, 'result.json'), 'utf8')),
      );
    }
    step('Preparing trusted checkout');
    state.revision = setup(dir, root, project, run, options.clone ?? checkout);
    if (recover(root)) step('Recovered interrupted promotion');
    mkdirSync(join(root, '.update-work'), { recursive: true });
    if (!request.review)
      await maintenance({ dir, root, runs, state, step, run }, options);
    step('Checking approved proposals');
    await reviews(root, runs, run);
    step('Finished');
    return state;
  } catch (error) {
    if (state.step) {
      state.status = 'Failed';
      step(`Failed: ${state.step}`);
    }
    throw error;
  } finally {
    guard.close();
  }
}

if (import.meta.main) {
  const request = JSON.parse(process.argv[3]);
  try {
    await runProject(resolve(process.argv[2]), request);
  } catch {
    console.error('Repository task failed; see repository status.');
    process.exitCode = 1;
  }
}
