import { createHash } from 'node:crypto';
import {
  appendFileSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import {
  AgentWorkflowRunner,
  OmegaRuntime,
  ProviderRegistry,
  agentStep,
  defineWorkflow,
  inputStep,
  outputStep,
} from '@future-agi/omega-core';
import { progress } from './progress.js';

const inputs = [
  'src',
  'test',
  'package.json',
  'package-lock.json',
  'sonar-project.properties',
  'node_modules',
];
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

// Include installed bytes as well as the lockfile. Never persist environment secrets.
function fingerprint(root, files) {
  const hash = createHash('sha256');
  hash.update(
    JSON.stringify([
      process.version,
      process.platform,
      process.arch,
      process.env.SONAR_HOST_URL,
      process.env.NODE_OPTIONS,
    ]),
  );
  function visit(name) {
    const path = join(root, name);
    const stat = lstatSync(path);
    if (stat.isDirectory()) {
      for (const child of readdirSync(path).sort((a, b) => a.localeCompare(b)))
        visit(join(name, child));
    } else if (stat.isFile()) {
      hash.update(JSON.stringify([name, stat.size])).update(readFileSync(path));
    } else if (!stat.isSymbolicLink() || !name.startsWith('node_modules')) {
      throw new Error('Unsupported validation input');
    }
  }
  for (const name of files) visit(name);
  return hash.digest('hex');
}

/** Tirion: Returns a regular file’s UTF-8 contents, returns null if the path is missing, and throws if it points to anything else. */
function current(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile()) throw new Error('Unexpected review target');
  return readFileSync(path, 'utf8');
}

const folder = (proposal) => (proposal.kind === 'tirion' ? 'test' : 'src');

/** Tirion: Checks that the source directory exists, each filename follows the allowed JavaScript naming pattern, and each file matches its expected original state. */
export function checkOriginal(root, proposal) {
  if (!lstatSync(join(root, folder(proposal))).isDirectory())
    throw new Error('Invalid source directory');
  for (const { file, before } of proposal.files) {
    if (
      !/^[\w-][\w.-]*\.js$/.test(file) ||
      current(join(root, folder(proposal), file)) !== before
    ) {
      throw new Error(`Stale proposal: ${file}. Generate a fresh preview.`);
    }
  }
}

// A proposal creates at most one helper, then atomically replaces its entry file.
// The approval holds the exact originals; never overwrite an unrelated edit.
export function reconcile(root, proposal, journal) {
  if (!existsSync(journal)) return false;
  const src = join(root, folder(proposal));
  const state = proposal.files.map((item) => current(join(src, item.file)));
  if (proposal.files.every((item, i) => state[i] === item.after)) return true;
  for (const [i, item] of proposal.files.entries()) {
    if (
      item.before === null &&
      state[i] === item.after &&
      state.at(-1) === proposal.files.at(-1).before
    ) {
      rmSync(join(src, item.file));
    }
  }
  checkOriginal(root, proposal);
  rmSync(journal);
  return false;
}

/** Tirion: Stages proposed files, verifies the originals, creates an installation journal, rechecks and installs each file, and attempts recovery if installation fails. */
function publish(root, proposal, work, journal) {
  const prepared = join(work, 'prepared');
  rmSync(prepared, { recursive: true, force: true });
  mkdirSync(prepared, { recursive: true });
  for (const item of proposal.files)
    writeFileSync(join(prepared, item.file), item.after, { flush: true });
  checkOriginal(root, proposal);
  writeFileSync(journal, 'installing', { flag: 'wx', flush: true });
  try {
    for (const item of proposal.files) {
      const target = join(root, folder(proposal), item.file);
      if (current(target) !== item.before)
        throw new Error('Source changed during installation');
      const ready = join(prepared, item.file);
      if (item.before === null)
        copyFileSync(ready, target, constants.COPYFILE_EXCL);
      else renameSync(ready, target);
    }
  } catch (error) {
    if (!reconcile(root, proposal, journal)) throw error;
  }
}

/** Tirion: Checks saved validation progress against the coverage digest and sets up test and SonarQube checks that record progress, test counts, and coverage evidence. */
async function validate(dir, work, run, record) {
  const coverage = join(dir, 'lcov.info');
  const proof = join(work, 'coverage.json');
  const store = progress(join(work, 'validation'));
  let checkpoint = store.load();
  if (checkpoint?.completedNodeIds.includes('tests')) {
    const expected = existsSync(proof) && readFileSync(proof, 'utf8');
    if (!existsSync(coverage) || digest(readFileSync(coverage)) !== expected)
      checkpoint = undefined;
  }
  if (checkpoint?.phase === 'finished') return;
  const provider = {
    id: 'local-review',
    supports: ['text'],
    async generate({ messages }) {
      const step = messages.findLast((m) => m.role === 'user').content;
      if (!['tests', 'sonar'].includes(step))
        throw new Error('Unknown validation step');
      record(step === 'tests' ? 'Running tests' : 'Checking SonarQube');
      const output = await run(
        dir,
        [
          'run',
          step === 'tests' ? 'test:coverage' : 'sonar',
          '--ignore-scripts',
        ],
        step === 'tests',
      );
      if (step === 'tests' && existsSync(coverage)) {
        const text = String(output);
        const passed = /^ℹ pass (\d+)/m.exec(text);
        const total = /^ℹ tests (\d+)/m.exec(text);
        const counts = passed && total ? `${passed[1]}/${total[1]}` : '';
        writeFileSync(join(work, 'tests.txt'), counts);
        cpSync(coverage, join(work, 'lcov.info'));
        writeFileSync(proof, digest(readFileSync(coverage)), { flush: true });
      }
      return { content: 'passed' };
    },
  };
  const agent = {
    id: 'organizer',
    name: 'Code Organizer',
    model: provider.id,
    tools: [],
    instructions: 'Validate the approved candidate.',
  };
  const { workflow } = defineWorkflow({
    id: 'validate-review',
    name: 'Validate cleanup',
    steps: [
      inputStep(),
      agentStep('tests', agent, { input: 'tests' }),
      agentStep('sonar', agent, { input: 'sonar' }),
      outputStep('done', { inputFrom: 'nodes.sonar.content' }),
    ],
  });
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
  });
  const runner = new AgentWorkflowRunner({
    runtime,
    agents: [agent],
    onEvent: store.onEvent,
  });
  const input = { input: { candidate: true } };
  const result = checkpoint
    ? await runner.resume(workflow, input, { checkpoint })
    : await runner.run(workflow, input);
  if (result.status !== 'succeeded')
    throw new Error(result.steps.at(-1)?.error ?? 'Validation failed');
}

/** Tirion: Recreates a working directory, copies the selected inputs, verifies their original contents, applies the proposed changes, and returns a fingerprint of the result. */
function candidate(root, proposal, dir, files) {
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const name of files)
    cpSync(join(root, name), join(dir, name), { recursive: true });
  checkOriginal(dir, proposal);
  for (const item of proposal.files)
    writeFileSync(join(dir, folder(proposal), item.file), item.after);
  return fingerprint(dir, files);
}

/** Tirion: Logs review progress, attempts recovery, validates a staged candidate, verifies that inputs remain unchanged, applies the changes locally, and cleans up on success or pauses on failure. */
export async function executeReview(
  root,
  queue,
  id,
  proposal,
  run,
  files = inputs,
) {
  const work = join(root, '.update-work', `review-${id}`);
  const journal = join(work, 'installing');
  const logs = join(queue.runs, `review-${id}`);
  mkdirSync(logs, { recursive: true });
  let stage;
  function record(step, paused = false) {
    stage = step;
    queue.record(id, step, paused);
    appendFileSync(
      join(logs, 'events.jsonl'),
      JSON.stringify({ timestamp: new Date().toISOString(), step }) + '\n',
      { flush: true },
    );
  }
  try {
    record('Checking source');
    if (!lstatSync(join(root, folder(proposal))).isDirectory())
      throw new Error('Invalid source directory');
    if (!reconcile(root, proposal, journal)) {
      checkOriginal(root, proposal);
      record('Preparing candidate');
      const original = fingerprint(root, files);
      const dir = join(work, 'candidate');
      const key = candidate(root, proposal, dir, files);
      writeFileSync(join(logs, 'candidate.txt'), key);
      const state = join(logs, key);
      mkdirSync(state, { recursive: true });
      const saved = join(state, 'lcov.info');
      if (existsSync(saved)) cpSync(saved, join(dir, 'lcov.info'));
      await validate(dir, state, run, record);
      record('Rechecking inputs');
      checkOriginal(root, proposal);
      if (
        fingerprint(dir, files) !== key ||
        fingerprint(root, files) !== original
      )
        throw new Error('Candidate changed during checks');
      record('Applying locally');
      publish(root, proposal, work, journal);
    }
    queue.applied(id);
  } catch (error) {
    record(`Paused: ${stage}`, true);
    throw error;
  }
  record('Applied');
  rmSync(work, { recursive: true, force: true });
}
