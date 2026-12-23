import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { dashboard } from '../src/dashboard.js';
import { snapshot } from '../src/monitor.js';

const time = '2026-12-22T03:00:00.000Z';
function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'control-center-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function run(root, id, steps, report) {
  const dir = join(root, id);
  mkdirSync(dir);
  const scan = id.startsWith('scan-');
  const lines = steps.map(step => JSON.stringify({ timestamp: time, [scan ? 'kind' : 'step']: step }));
  writeFileSync(join(dir, scan ? 'events.jsonl' : 'manager.jsonl'), lines.join('\n') + '\n{');
  if (report) writeFileSync(join(dir, scan ? 'dependencies.json' : 'decisions.json'), JSON.stringify(report));
}

test('monitor distinguishes applied changes, validation, incomplete logs and failures without raw errors', t => {
  const root = fixture(t);
  const plan = [{name:'sample', from:'1.0.0', to:'1.1.0', reason:null}, {name:'hold',reason:'too recent'}];
  run(root,'update-1',['tests','sonarqube','promote','applied'], {status:'applied',apply:true,plan});
  run(root,'update-2',['tests','failed'], {status:'failed',plan,error:'private credentials'});
  run(root,'update-3',['tests','sonarqube','validated: dry run'], {status:'validated: dry run',plan});
  run(root,'update-4',['tests']);
  run(root,'update-5',['tests','deferred'],{status:'deferred: missing configuration'});
  run(root,'scan-1',['workflow.finished'],{dependencies:[{name:'sample',status:'update',installed:'1',latest:'2'}]});
  run(root,'scan-2',['workflow.failed']);
  run(root,'scan-3',['workflow.started']);
  run(root,'scan-bad',['workflow.finished'],{});
  writeFileSync(join(root,'nightly.jsonl'),JSON.stringify({timestamp:time,status:'initialized'})+'\n');
  const data = snapshot(root);
  const byId = Object.fromEntries(data.runs.map(row=>[row.id,row]));
  assert.equal(data.nightly[0].label,'initialized');
  assert.equal(data.warnings.length,1);
  assert.equal(byId['update-1'].changed,1);
  assert.equal(byId['update-1'].checks.SonarQube,'Passed');
  assert.equal(byId['update-2'].checks.Tests,'Not confirmed');
  assert.match(byId['update-2'].summary,/tests/);
  assert.equal(byId['update-3'].changed,0);
  assert.equal(byId['update-4'].status,'Incomplete');
  assert.equal(byId['update-5'].status,'Deferred');
  assert.match(byId['scan-1'].summary,/1 checked/);
  assert.equal(byId['scan-2'].status,'Failed');
  assert.equal(byId['scan-3'].status,'Incomplete');
  assert.doesNotMatch(JSON.stringify(data),/private credentials/);
});

test('run detail separates Tirion advice from actual update status', t => {
  const root = fixture(t);
  run(root, 'scan-1', ['workflow.finished'], { dependencies: [{ name: 'sample', status: 'update',
    assessment: { risk: 'LOW', reason: 'Patch' } }] });
  run(root, 'update-1', ['tests', 'failed'], { status: 'failed', plan: [{ name: 'sample', reason: null,
    recommendation: { decision: 'UPDATE', reason: 'Stage patch' } }] });
  const rows = Object.fromEntries(snapshot(root).runs.map(row => [row.id, row]));
  assert.match(rows['scan-1'].packages[0].reason, /Tirion LOW: Patch/);
  assert.match(rows['update-1'].packages[0].reason, /not applied · Tirion UPDATE: Stage patch/);
  assert.equal(rows['update-1'].changed, 0);
});

test('demo reports pair only inside their own folder and never count as live runs', t => {
  const root = fixture(t);
  const sample = (name, fix, stamp) => {
    const dir = join(root, name, 'reports', fix ? 'flake-1' : 'flake-2');
    mkdirSync(dir, { recursive:true });
    const report = { count:4, total:1, status:'Completed', fix, findings:[] };
    writeFileSync(join(dir,'flake.jsonl'),JSON.stringify({timestamp:stamp,step:'Completed'})+'\n');
    writeFileSync(join(dir,'reliability.json'), JSON.stringify(report));
  };
  sample('demo-port-a',true,time);
  sample('demo-port-b',true,time);
  sample('demo-port-a',false,'2026-12-22T03:05:00.000Z');
  mkdirSync(join(root,'demo-port-empty'));
  const { demos, runs, warnings } = snapshot(root);
  assert.equal(runs.length,0);
  assert.deepEqual(warnings,[]);
  assert.equal(demos.length,2);
  assert.equal(demos[0].id,'demo-port-a');
  assert.equal(demos[0].before.fix,true);
  assert.equal(demos[0].after.fix,false);
  assert.equal(demos[1].after,undefined);
});

test('latest watch session reports changes without counting old failures or repeated events', t => {
  const root = fixture(t);
  assert.equal(snapshot(root).session, null);
  run(root, 'update-1', ['tests','sonarqube','promote','applied'], {status:'applied',plan:[{name:'pkg',from:'1',to:'2',reason:null}]});
  const watch = lines => lines.map(line => `${time}  ${line}\n`).join('');
  writeFileSync(join(root,'watch-20261221.log'), '2026-12-21T03:00:00.000Z  Monitoring started; old\n2026-12-21T03:10:00.000Z  NightShift maintenance Failed\n');
  writeFileSync(join(root,'nightly.jsonl'), JSON.stringify({timestamp:time,status:'Code Organizer: Tirion comments applied to file.js'})+'\n');
  const log = join(root,'watch-20261222.log');
  const body = watch(['Monitoring started; cutoff', 'NightShift local baseline recorded', 'NightShift maintenance Completed', 'pkg/repo maintenance Deferred']);
  writeFileSync(log, body);
  assert.equal(snapshot(root).session.end, undefined);
  writeFileSync(log, body + watch(['Monitoring ended; done','recovery test | Recovery | Verified checkpoint loaded, 3 remaining']) + '2026-12-23T00:00:00.000Z  NightShift maintenance Failed\n');
  const s = snapshot(root).session;
  assert.deepEqual([s.completed,s.failed,s.deferred,s.validated],[1,0,1,1]);
  assert.deepEqual(s.files,['file.js']);
  assert.deepEqual(s.packages,['pkg 1 → 2']);
  assert.equal(s.recovery,true);
  assert.equal(s.end,Date.parse(time));
});

async function start(root) {
  const server = dashboard(root).listen(0,'127.0.0.1');
  await once(server,'listening');
  return { url: `http://127.0.0.1:${server.address().port}`, close: async () => {
    server.close();
    await once(server,'close');
  } };
}

test('local agent API deduplicates events, persists across restarts and rejects invalid or cross-origin posts', async t => {
  const root = fixture(t);
  const first = await start(root);
  const event = {id:'run1',agent:'Builder',project:'App',status:'Failed',summary:'Build stopped',time};
  const post = (body,headers={}) => fetch(`${first.url}/api/v1/agent-events`,{
    method:'POST',headers:{'content-type':'application/json',...headers},body:JSON.stringify(body),
  });
  try {
    assert.equal((await post(event)).status,201);
    assert.equal((await post(event)).status,200);
    assert.equal((await post({})).status,400);
    assert.equal((await post(event,{Origin:'null'})).status,403);
    assert.equal((await post('a'.repeat(8500))).status,413);
    assert.equal((await fetch(`${first.url}/.env`)).status,404);
    assert.equal((await fetch(`${first.url}/api/runs`,{method:'DELETE'})).status,405);
  } finally { await first.close(); }
  const second = await start(root);
  try {
    const {runs} = await (await fetch(`${second.url}/api/runs`)).json();
    assert.deepEqual(runs,[{...event,id:'agent:run1'}]);
  } finally { await second.close(); }
});
