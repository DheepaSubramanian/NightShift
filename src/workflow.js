import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, agentStep, defineWorkflow, inputStep, outputStep,
} from '@future-agi/omega-core';
import { progress } from './progress.js';
import { assess } from './tirion-analysis.js';
import { inspect, inventory } from './scanner.js';

/** Tirion: Returns the first scan directory matching the key that lacks a dependency report, or creates a new unique directory if none exists. */
function runDirectory(runs, key) {
  mkdirSync(runs, { recursive: true });
  const prefix = `scan-${key}-`;
  for (const entry of readdirSync(runs, { withFileTypes: true })) {
    const dir = join(runs, entry.name);
    if (entry.isDirectory() && entry.name.startsWith(prefix) && !existsSync(join(dir, 'dependencies.json'))) {
      return dir;
    }
  }
  return mkdtempSync(join(runs, prefix + Date.now() + '-'));
}

/** Tirion: Creates a local provider that inspects the dependency named in the latest user message, optionally assesses available updates, and returns JSON or throws for unknown dependencies. */
function scanner(root, items, query, ask) {
  return {
    id: 'local-scanner', supports: ['text'],
    async generate({ messages }) {
      const name = messages.findLast(message => message.role === 'user').content;
      const item = items.find(candidate => candidate.name === name);
      if (!item) throw new Error('Unexpected scan input');
      const row = await inspect(root, item, query);
      if (ask && row.status === 'update') row.assessment = assess(row, ask);
      return { content: JSON.stringify(row) };
    },
  };
}

/** Tirion: Builds and runs or resumes a workflow with one step per dependency, records progress events, and throws an error if the workflow fails. */
async function executeScan(root, items, store, checkpoint, query, ask) {
  const provider = scanner(root, items, query, ask);
  const agent = {
    id: 'scanner', name: 'Dependency scanner', model: provider.id,
    instructions: 'Report npm versions and compatibility for one direct dependency.', tools: [],
  };
  const steps = items.map((item, i) => agentStep(`scan_${i}`, agent, { input: item.name }));
  const { workflow } = defineWorkflow({
    id: 'dependency-scan', name: 'Dependency scan',
    steps: [inputStep(), ...steps, outputStep('final', { inputFrom: 'input.count' })],
  });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
  const runner = new AgentWorkflowRunner({ runtime, agents: [agent], onEvent: store.onEvent,
    maxSupersteps: items.length + 3 });
  const input = { input: { count: items.length } };
  const result = checkpoint ? await runner.resume(workflow, input, { checkpoint }) : await runner.run(workflow, input);
  if (result.status !== 'succeeded') throw new Error(result.steps.at(-1)?.error ?? JSON.stringify(result.output));
}

/** Tirion: Inventories dependencies, resumes or starts a scan if needed, writes a timestamped JSON report atomically, and returns its path and dependency results. */
export async function scan(root, runs, query, ask) {
  const items = inventory(root);
  const key = createHash('sha256').update(JSON.stringify([root, process.version, items, Boolean(ask)])).digest('hex').slice(0, 16);
  const dir = runDirectory(runs, key);
  const store = progress(dir);
  const checkpoint = store.load();
  if (checkpoint) store.onEvent({ timestamp: new Date().toISOString(), kind: 'checkpoint loaded' });
  if (checkpoint?.phase !== 'finished') await executeScan(root, items, store, checkpoint, query, ask);
  const { nodes } = store.load().state;
  const dependencies = items.map((_, i) => JSON.parse(nodes[`scan_${i}`].content));
  const report = { timestamp: new Date().toISOString(), dependencies };
  const path = join(dir, 'dependencies.json');
  writeFileSync(`${path}.tmp`, JSON.stringify(report, null, 2), { flush: true });
  renameSync(`${path}.tmp`, path);
  return { path, dependencies };
}
