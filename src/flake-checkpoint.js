import { projectDigest } from './project-files.js';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join, resolve, relative } from 'node:path';
import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, agentStep, defineWorkflow,
  inputStep, outputStep } from '@future-agi/omega-core';
import { progress } from './progress.js';

/** Tirion: Writes the value as indented JSON to a temporary file, flushes it to disk, then renames it to the destination. */
export function save(path, value) {
  writeFileSync(`${path}.tmp`, JSON.stringify(value, null, 2), { flush: true, mode: 0o600 });
  renameSync(`${path}.tmp`, path);
}

/** Tirion: Hashes the project path, runtime version, settings, dependency metadata and either a repository digest or source and test files, returning a shortened hash in repository mode. */
export function fingerprint(root, count, fix, mode) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([1, resolve(root), process.version, count, fix, mode]));
  function add(name) {
    const bytes = readFileSync(join(root, name));
    hash.update(JSON.stringify([name, bytes.length])).update(bytes);
    return bytes;
  }
  add('package.json');
  const lock = JSON.parse(add('package-lock.json'));
  for (const name of Object.keys(lock.packages ?? {})) {
    if (!name.startsWith('node_modules/') || name.includes('..')) continue;
    const manifest = join(name, 'package.json');
    if (existsSync(join(root, manifest))) add(manifest);
  }
  if (mode.startsWith('repository')) return hash.update(projectDigest(root)).digest('hex').slice(0, 24);
  for (const folder of ['src', 'test']) {
    const files = readdirSync(resolve(root, folder), { recursive: true, withFileTypes: true })
      .filter(entry => entry.isFile()).map(entry => join(entry.parentPath, entry.name));
    for (const file of files.sort((a, b) => a.localeCompare(b))) add(relative(root, file));
  }
  return hash.digest('hex');
}

/** Tirion: Reuses an unfinished run directory matching the key or creates a new uniquely named directory. */
export function openRun(runs, key) {
  mkdirSync(runs, { recursive: true });
  const suffix = `-${key}-`;
  const prior = readdirSync(runs, { withFileTypes: true })
    .find(entry => entry.isDirectory() && entry.name.startsWith('flake-') && entry.name.includes(suffix) &&
      !existsSync(join(runs, entry.name, 'reliability.json')));
  return prior ? join(runs, prior.name) : mkdtempSync(join(runs, `flake-${Date.now()}${suffix}`));
}

/** Tirion: Sets up repeated test runs, resumes saved progress, rejects empty samples and logs completed checkpoints. */
export async function repetitions({ dir, count, run, log, phase = 'Sample' }) {
  const store = progress(dir);
  const checkpoint = store.load();
  const ids = Array.from({ length: count }, (_, index) => `run_${index + 1}`);
  const completed = ids.filter(id => checkpoint?.state.nodes[id]?.content).length;
  if (checkpoint) log(`Resumed ${phase}: ${completed}/${count} saved`);
  if (checkpoint?.phase !== 'finished') {
    const provider = { id: 'local-test-runner', supports: ['text'], async generate({ messages }) {
      const id = messages.findLast(message => message.role === 'user').content;
      if (!ids.includes(id)) throw new Error('Invalid repetition');
      log(`${phase} ${ids.indexOf(id) + 1}/${count}`);
      const rows = await run();
      if (!Array.isArray(rows) || !rows.length) throw new Error('Empty test sample');
      return { content: JSON.stringify(rows) };
    } };
    const agent = { id: 'flake-doctor', name: 'Flaky Test Agent', model: provider.id,
      instructions: 'Collect one isolated test repetition.', tools: [] };
    const steps = ids.map(id => agentStep(id, agent, { input: id }));
    const { workflow } = defineWorkflow({ id: 'flake-repetitions', name: phase,
      steps: [inputStep(), ...steps, outputStep('final', { inputFrom: 'input.count' })] });
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
    const runner = new AgentWorkflowRunner({ runtime, agents: [agent], onEvent(event) {
      store.onEvent(event);
      if (event.checkpoint?.phase === 'after_superstep' && event.superstep > 0 && event.superstep <= count) {
        log(`${phase}: ${event.superstep}/${count} saved`);
      }
    } });
    const input = { input: { count } };
    const result = checkpoint ? await runner.resume(workflow, input, { checkpoint }) : await runner.run(workflow, input);
    if (result.status !== 'succeeded') throw new Error(result.steps.at(-1)?.error ?? 'Test repetition failed');
  }
  const { nodes } = store.load().state;
  return ids.map(id => JSON.parse(nodes[id].content));
}
