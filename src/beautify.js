import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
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
import { randomUUID } from 'node:crypto';
import { commentSource, organize } from './organize.js';
import { progress } from './progress.js';
import { reviewQueue, proposalId } from './reviews.js';
import { askTirion, verifyTestPatch } from './tirion-repair.js';
import { probe } from './flake-probe.js';
import { executeReview } from './review-run.js';
import { npm } from './stage.js';

const moduleName = /^[\w-][\w.-]*\.js$/;

/** Tirion: Validates the JavaScript filename and file type, then reads the regular file directly under src as UTF-8 text. */
function source(root, file) {
  if (!moduleName.test(file))
    throw new Error('Choose a JavaScript filename directly under src/');
  const directory = join(root, 'src');
  const path = join(directory, file);
  if (!lstatSync(directory).isDirectory() || !lstatSync(path).isFile())
    throw new Error('Expected a regular source file');
  return readFileSync(path, 'utf8');
}

/** Tirion: Generates comments and replaces the source through a temporary file only if the original remains unchanged, then cleans up the temporary file. */
function addComments(root, file, original, ask) {
  const text = commentSource(original, ask);
  if (text === original) return text;
  const path = join(root, 'src', file);
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    writeFileSync(temp, text, { flag: 'wx', flush: true, mode: lstatSync(path).mode });
    if (source(root, file) !== original || !readFileSync(path).equals(Buffer.from(original)))
      throw new Error('Source changed during annotation');
    renameSync(temp, path);
    return text;
  } finally {
    rmSync(temp, { force: true });
  }
}

/** Tirion: Skips files with existing approvals, optionally adds comments, and prepares a checkpointed workflow to generate a refactoring preview. */
export async function propose(root, file, runs, queue, ask, log = () => {}) {
  if (queue.list().some(row => row.status === 'Approved' && row.proposal.file === file))
    return 'Existing approval';
  const original = source(root, file);
  let text = original;
  if (ask) {
    try {
      text = addComments(root, file, original, ask);
    } catch {
      log(`Code Organizer: comments skipped for ${file}`, file);
      if (source(root, file) !== original) throw new Error('Source changed');
    }
    if (text !== original) log(`Code Organizer: Tirion comments applied to ${file}`, file);
  }
  const canSplit = !existsSync(
    join(root, 'src', file.slice(0, -3) + '.helpers.js'),
  );
  const store = progress(
    join(runs, `beautify-${proposalId({ file, text, canSplit, version: 2 })}`),
  );
  const checkpoint = store.load();
  const provider = {
    id: 'local-javascript',
    supports: ['text'],
    async generate() {
      const proposal = await organize(file, text, canSplit, true);
      return { content: JSON.stringify(proposal) };
    },
  };
  const agent = {
    id: 'organizer',
    name: 'Code Organizer',
    model: provider.id,
    tools: [],
    instructions:
      'Prepare a reviewable JavaScript refactor without modifying source files.',
  };
  const { workflow } = defineWorkflow({
    id: 'code-review',
    name: 'Prepare cleanup',
    steps: [
      inputStep(),
      agentStep('preview', agent, { input: file }),
      outputStep('final', { inputFrom: 'nodes.preview.content' }),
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
  const input = { input: { file } };
  let result;
  if (checkpoint?.phase === 'finished')
    result = {
      status: 'succeeded',
      output: checkpoint.state.nodes.preview.content,
    };
  else
    result = checkpoint
      ? await runner.resume(workflow, input, { checkpoint })
      : await runner.run(workflow, input);
  if (result.status !== 'succeeded')
    throw new Error(result.steps.at(-1)?.error ?? 'Preview failed');
  const proposal = JSON.parse(result.output);
  return queue.structure(file, proposal);
}

// Caller holds the manager or project lock. Only comments bypass review.
export async function nightlyPreviews(root, runs, ask) {
  const queue = reviewQueue(runs);
  let annotated = 0;
  let skipped = 0;
  const log = (status, file) => {
    if (status.startsWith('Code Organizer: Tirion comments applied')) annotated++;
    if (status.startsWith('Code Organizer: comments skipped')) skipped++;
    appendFileSync(
      join(runs, 'nightly.jsonl'),
      JSON.stringify({ timestamp: new Date().toISOString(), status, file }) +
        '\n',
      { flush: true },
    );
  };
  let checked = 0;
  let failed = 0;
  try {
    const entries = readdirSync(join(root, 'src'), { withFileTypes: true });
    for (const entry of entries) {
      const file = entry.name;
      if (
        !entry.isFile() ||
        !moduleName.test(file) ||
        file.endsWith('.helpers.js')
      )
        continue;
      checked++;
      try {
        const result = await propose(root, file, runs, queue, ask, log);
        log(`Code Organizer: ${file} · ${result}`, file);
      } catch {
        failed++;
        log(`Code Organizer: preview failed for ${file}`, file);
      }
    }
    const summary = `Code Organizer: ${checked} modules checked, ${failed} previews failed · Tirion comments: ${annotated} files updated, ${skipped} skipped`;
    log(summary);
    return summary;
  } finally {
    queue.close();
  }
}

/** Tirion: Applies an approved proposal after verifying its test patch or rebuilding its preview, requiring two successful test checks before coverage for test patches. */
export async function applyReview(root, queue, id, run = npm, files) {
  const proposal = queue.approved(id);
  if (proposal.kind === 'tirion') {
    verifyTestPatch(proposal);
    return executeReview(
      root,
      queue,
      id,
      proposal,
      async (dir, args, capture) => {
        if (args[1] === 'test:coverage') {
          for (let attempt = 0; attempt < 2; attempt++) {
            const rows = probe(
              dir,
              undefined,
              files
                ? {
                    PATH: process.env.PATH,
                    SystemRoot: process.env.SystemRoot,
                    TEMP: dir,
                    TMP: dir,
                    TMPDIR: dir,
                  }
                : process.env,
            );
            if (
              !rows.some(
                (row) =>
                  row.file === proposal.file && row.line === proposal.line,
              ) ||
              rows.some((row) => row.skipped || row.result !== 'pass')
            )
              throw new Error('Flaky test verification failed');
          }
        }
        return run(dir, args, capture);
      },
      files,
    );
  }
  const rebuilt = await organize(
    proposal.file,
    proposal.files.at(-1).before,
    proposal.files.length > 1,
    proposal.kind === 'structure',
  );
  if (proposalId(rebuilt) !== id)
    throw new Error('Preview changed; generate a new proposal');
  await executeReview(root, queue, id, proposal, run, files);
}

/** Tirion: Processes the last approved, unpaused entry in the queue and pauses it for verification if processing fails while it remains eligible. */
export async function processNext(root, queue, run = npm, files) {
  const next = queue
    .list()
    .reverse()
    .find((row) => row.status === 'Approved' && !row.paused);
  if (!next) return;
  try {
    await applyReview(root, queue, next.id, run, files);
  } catch (error) {
    const row = queue.list().find((item) => item.id === next.id);
    if (row.status === 'Approved' && !row.paused)
      queue.record(next.id, 'Paused: verify preview', true);
    throw error;
  }
}

if (import.meta.main) {
  const root = process.cwd();
  const runs = resolve(process.env.RUNS_DIRECTORY || 'runs');
  const queue = reviewQueue(runs);
  const work = join(root, '.update-work');
  mkdirSync(work, { recursive: true });
  const lock = new DatabaseSync(join(work, 'manager.sqlite'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    const [, , command = 'monitor.js', id] = process.argv;
    if (command === '--next') await processNext(root, queue);
    else if (command === '--apply') {
      await applyReview(root, queue, id);
      console.log('Applied approved proposal locally:', id);
    } else
      console.log('Code Review:', await propose(root, command, runs, queue, process.env.NIGHTSHIFT_TIRION_CLI === 'off' ? undefined : askTirion, console.log));
  } finally {
    lock.close();
    queue.close();
  }
}
