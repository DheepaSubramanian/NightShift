import { appendFileSync, existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { recover } from './transaction.js';
import { stage } from './stage.js';

const root = process.cwd();
const work = join(root, '.update-work');
const runs = resolve(process.env.RUNS_DIRECTORY || 'runs');
const cycle = process.argv.includes('--shift-cycle');
const nightly = cycle || process.argv.includes('--nightly');
const apply = nightly || process.argv.includes('--apply');

/** Tirion: Clears previous update artifacts, logs progress, scans and evaluates dependencies when run through npm, then stages eligible updates or optionally validates current versions. */
async function manage(recovered, ask) {
  const dir = mkdtempSync(join(runs, `update-${Date.now()}-`));
  const log = step => appendFileSync(join(dir, 'manager.jsonl'),
    `${JSON.stringify({ timestamp: new Date().toISOString(), step })}\n`, { flush: true });
  const report = { apply, status: 'started' };
  console.log('Update report:', dir);
  try {
    if (recovered) log('rolled back interrupted promotion');
    if (existsSync(join(work, 'committed'))) log('previous promotion committed');
    for (const name of ['candidate', 'committed']) rmSync(join(work, name), { recursive: true, force: true });
    if (!process.env.npm_execpath) {
      report.status = 'recovery complete; run npm run dry-run to scan';
      console.log(report.status);
      return;
    }
    const { scan } = await import('./workflow.js');
    const { evaluate } = await import('./manager.js');
    log('scan');
    const { dependencies, path } = await scan(root, runs, undefined, ask);
    report.scan = dirname(path);
    for (const row of dependencies) {
      if (row.assessment) log(`Tirion risk: ${row.assessment.risk}`);
    }
    log('review');
    report.plan = await evaluate(dependencies, dir, ask);
    for (const item of report.plan) {
      if (item.recommendation) log(`Tirion: ${item.name} · ${item.recommendation.decision}`);
    }
    console.table(report.plan);
    const batch = report.plan.filter(row => !row.reason);
    if (batch.length) report.status = stage(root, batch, apply, log);
    else if (nightly || process.argv.includes('--verify-current')) {
      log('no eligible updates; validating current versions only');
      report.status = stage(root, [], false, log);
      if (report.status === 'validated: dry run') report.status = 'no eligible updates; current versions validated';
    } else report.status = 'no eligible updates';
    if (report.status.startsWith('deferred')) process.exitCode = 2;
    return report.status;
  } catch (error) {
    report.status = 'failed';
    report.error = error.message;
    throw error;
  } finally {
    log(report.status);
    const file = join(dir, 'decisions.json');
    writeFileSync(`${file}.tmp`, JSON.stringify(report, null, 2), { flush: true });
    renameSync(`${file}.tmp`, file);
    if (!existsSync(join(work, 'rollback'))) {
      for (const name of ['candidate', 'committed']) rmSync(join(work, name), { recursive: true, force: true });
    }
  }
}

mkdirSync(work, { recursive: true });
const guard = new DatabaseSync(join(work, 'manager.sqlite'));
try {
  guard.exec('BEGIN EXCLUSIVE');
  if (resolve(process.env.TARGET_PROJECT_PATH || '.') !== root) throw new Error('Updates support only this project');
  mkdirSync(runs, { recursive: true });
  const recovered = recover(root);
  if (nightly) {
    // Task Scheduler launches node directly, even during recovery of package.json.
    const bin = dirname(process.execPath);
    process.env.npm_execpath ??= join(bin, 'node_modules', 'npm', 'bin', 'npm-cli.js');
    if (!existsSync(process.env.npm_execpath)) throw new Error('Cannot locate npm CLI');
    if (process.platform === 'win32') process.env.PATH = `${bin};${process.env.PATH}`;
    const { tick } = await import('./schedule.js');
    // A bounded shift schedules its own project runs, without advancing the daily checkpoint.
    const runLocal = async () => {
      const { askTirion, nightlyTestProposals } = await import('./tirion-repair.js');
      const ask = process.env.NIGHTSHIFT_TIRION_CLI === 'off' ? undefined : askTirion;
      if (existsSync(join(root, 'package.json'))) {
        const { nightlyPreviews } = await import('./beautify.js');
        console.log(await nightlyPreviews(root, runs, ask));
        const { checkFlakes } = await import('./flakes.js');
        const report = await checkFlakes(root, runs, { mode: 'nightly', ask });
        console.log(report.summary);
        nightlyTestProposals(root, runs, report);
      }
      return manage(recovered, ask);
    };
    if (cycle) console.log(await runLocal());
    else console.log(await tick(runs, async () => {
      try {
        return await runLocal();
      } finally {
        const { nightlyProjects } = await import('./repository-api.js');
        await nightlyProjects(runs);
      }
    }));
  } else {
    const status = await manage(recovered);
    if (status) console.log(status);
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  guard.close();
}
