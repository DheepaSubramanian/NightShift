import { AgentWorkflowRunner, OmegaRuntime, ProviderRegistry, agentStep, defineWorkflow,
  inputStep, outputStep } from '@future-agi/omega-core';
import semver from 'semver';
import { progress } from './progress.js';

import { recommend } from './tirion-analysis.js';

const omega = '@future-agi/omega-';
const week = 7 * 86400000;

/** Tirion: Returns the existing status or a reason to block an update, allowing only exactly pinned patch or minor releases at least a week old with no issues beyond the declared range. */
function reason(row, now) {
  if (row.status !== 'update') return row.status;
  if (!['patch', 'minor'].includes(semver.diff(row.installed, row.latest))) return 'excluded by version policy';
  if (row.range !== row.installed || row.locked !== row.installed) return 'requires a matching exact pin';
  const blockers = row.issues.filter(issue => issue !== 'Outside declared range');
  if (blockers.length) return blockers.join('; ');
  const date = Date.parse(row.published);
  if (!Number.isFinite(date)) return 'release age unknown';
  if (now - date < week) return `eligible after ${new Date(date + week).toISOString()}`;
  return null;
}

/** Tirion: Builds an update plan with package names, installed and target versions, and eligibility reasons, then applies the Omega package rules. */
export function decisions(rows, now = Date.now()) {
  const plan = rows.map(row => ({ name: row.name, from: row.installed, to: row.latest, reason: reason(row, now) }));
  enforceFamily(plan);
  return plan;
}

/** Tirion: Blocks otherwise eligible Omega packages if their target versions differ or any member is blocked for a reason other than being current. */
function enforceFamily(plan) {
  const family = plan.filter(row => row.name.startsWith(omega));
  const versions = new Set(family.map(row => row.to));
  if (versions.size > 1 || family.some(row => row.reason && row.reason !== 'current')) {
    for (const row of family) row.reason ??= 'Omega packages must move together';
  }
}

/** Tirion: Builds the update plan and, when asked, adds recommendations for eligible updates, blocks high-risk or deferred updates, and reapplies the Omega package rules. */
function review(rows, ask) {
  const plan = decisions(rows);
  if (!ask) return plan;
  for (const [index, item] of plan.entries()) {
    if (item.reason) continue;
    const row = rows[index];
    item.recommendation = recommend(row, ask);
    if (row.assessment?.risk === 'HIGH') item.reason = `Tirion high risk: ${row.assessment.reason}`;
    else if (item.recommendation.decision === 'DEFER') item.reason = 'Tirion deferred';
  }
  enforceFamily(plan);
  return plan;
}

/** Tirion: Runs the dependency review through a local agent workflow, reports progress, and returns the parsed results or throws an error if the workflow fails. */
export async function evaluate(rows, dir, ask) {
  const provider = { id: 'local-policy', supports: ['text'], generate: async () => ({ content: JSON.stringify(review(rows, ask)) }) };
  const agent = { id: 'manager', name: 'Update manager', model: provider.id,
    instructions: 'Select compatible, mature, pinned patch and minor updates as one batch.', tools: [] };
  const { workflow } = defineWorkflow({ id: 'update-policy', name: 'Review scanner results', steps: [
    inputStep(), agentStep('review', agent, { input: 'Review the dependency report' }),
    outputStep('final', { inputFrom: 'nodes.review.content' }),
  ] });
  const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(provider) });
  const runner = new AgentWorkflowRunner({ runtime, agents: [agent], onEvent: progress(dir).onEvent });
  const result = await runner.run(workflow, { input: { count: rows.length } });
  if (result.status !== 'succeeded') throw new Error('Update policy evaluation failed');
  return JSON.parse(result.output);
}
