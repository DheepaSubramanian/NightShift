import { appendFileSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// One directory per logical run, shared by all process attempts at that run.
export function progress(directory) {
  mkdirSync(directory, { recursive: true });
  const file = join(directory, 'checkpoint.json');
  const log = join(directory, 'events.jsonl');

  function load() {
    try {
      return JSON.parse(readFileSync(file, 'utf8'));
    } catch (error) {
      if (error.code === 'ENOENT') return undefined;
      throw error;
    }
  }

  function onEvent(event) {
    const { kind, timestamp, workflowRunId, nodeId, superstep, attempt, checkpoint } = event;
    if (kind === 'workflow.model.stream') return;
    if (kind === 'workflow.checkpointed') {
      const temporary = `${file}.tmp`;
      writeFileSync(temporary, JSON.stringify(checkpoint), { flush: true, mode: 0o600 });
      renameSync(temporary, file);
    }
    const record = { timestamp, workflowRunId, kind, nodeId, superstep, attempt, phase: checkpoint?.phase };
    appendFileSync(log, `${JSON.stringify(record)}\n`, { flush: true, mode: 0o600 });
  }

  return { load, onEvent };
}
