import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { main } from './deps-triage.mjs';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'sutura-inventory-cli-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const state = join(root, '.sutura/deps-triage');
  await mkdir(state, { recursive: true, mode: 0o700 });
  const repositories = ['complete', 'missing'].map(name => ({
    slug: 'example/' + name,
    checkout: join(root, name),
    integrationBranch: 'develop',
    gates: [{ name: 'syntax', command: ['node', '--check', 'index.mjs'], timeoutMinutes: 1 }],
  }));
  execFileSync('git', ['init', '-q', repositories[0].checkout]);
  execFileSync('git', ['-C', repositories[0].checkout, 'remote', 'add', 'origin', 'https://github.com/example/complete.git']);
  await writeFile(join(state, 'config.json'), JSON.stringify({
    schemaVersion: 'sutura-deps-triage-config-v1', worktreeRoot: join(root, 'candidates'), repositories,
  }), { mode: 0o600 });
  const lines = [];
  return { root, state, lines, deps: {
    root, now: () => new Date('2026-12-10T12:00:00Z'), output: line => lines.push(line),
  } };
}

test('inventory persists each result privately and reports a partial success', { timeout: 30_000 }, async t => {
  const { state, lines, deps } = await fixture(t);
  const gh = async () => JSON.stringify({ data: { repository: { pullRequests: {
    nodes: [], pageInfo: { hasNextPage: false, endCursor: null },
  } } } });
  assert.equal(await main(['--', 'inventory'], { ...deps, gh }), 0);
  const day = join(state, 'inventory', '2026-12-10');
  const complete = join(day, 'example__complete.json');
  assert.equal(JSON.parse(await readFile(complete, 'utf8')).pullRequests.length, 0);
  const missing = JSON.parse(await readFile(join(day, 'example__missing.json'), 'utf8'));
  assert.equal(missing.status, 'blocked(checkout)');
  for (const dir of [state, join(state, 'inventory'), day]) assert.equal((await stat(dir)).mode & 0o777, 0o700);
  assert.equal((await stat(complete)).mode & 0o777, 0o600);
  assert.match(lines.join('\n'), /example\/complete.*0 pull requests/);
  assert.match(lines.join('\n'), /example\/missing.*blocked\(checkout\)/);
});

test('inventory reports the provider error and fails when every repository is blocked', { timeout: 30_000 }, async t => {
  const { deps, lines } = await fixture(t);
  const gh = async () => { throw new Error('GitHub unavailable'); };
  assert.equal(await main(['inventory'], { ...deps, gh }), 1);
  assert.match(lines.join('\n'), /blocked\(inventory\).*GitHub unavailable/);
});

test('private dependency state is ignored by git', { timeout: 30_000 }, () => {
  execFileSync('git', ['check-ignore', '-q', '.sutura/deps-triage/x']);
});

test('refuses to write inventories through public or redirected state directories', { timeout: 30_000 }, async t => {
  const { root, state, deps } = await fixture(t);
  await chmod(state, 0o755);
  const gh = async () => { throw new Error('unexpected network call'); };
  await assert.rejects(main(['inventory'], { ...deps, gh }), /private directory/u);
  await chmod(state, 0o700);
  await symlink(root, join(state, 'inventory'));
  await assert.rejects(main(['inventory'], { ...deps, gh }), /private directory/u);
  await assert.rejects(stat(join(root, '2026-12-10')), { code: 'ENOENT' });
});

test('rejects a public or symlinked private configuration before reading it', { timeout: 30_000 }, async t => {
  const { root, state, deps } = await fixture(t);
  deps.gh = async () => { throw new Error('unexpected network call'); };
  const config = join(state, 'config.json');
  await chmod(config, 0o644);
  await assert.rejects(main(['inventory'], deps), /config.json.*private regular file/u);
  const contents = await readFile(config);
  await rm(config);
  const outside = join(root, 'outside.json');
  await writeFile(outside, contents, { mode: 0o600 });
  await symlink(outside, config);
  await assert.rejects(main(['inventory'], deps), /config.json.*private regular file/u);
});

test('status reads a new ledger, and recovery commands identify an unknown run', { timeout: 30_000 }, async t => {
  const { deps, lines } = await fixture(t);
  assert.equal(await main(['status'], deps), 0);
  assert.deepEqual(JSON.parse(lines.join('\n')).runs, []);
  await assert.rejects(main(['finish','UNKNOWN'], deps), /run ID/);
  await assert.rejects(main(['resume','--reason','reviewed'], deps), /No recorded safety halt/);
});

test('inventory readout identifies owner-held updates and includes the retry command', async () => {
  const {formatInventory} = await import('./deps-triage.mjs');
  const key = 'npm:test@1';
  const lines = formatInventory({status:'ok',repository:'example/repo',pullRequests:[{number:1,title:'test',checkState:'red',failingChecks:['CI'],updateKeys:[key]}],updates:[{key,class:'routine',cooling:false}]},
    {[key]:{needsOwner:true,reasons:['attempt one','attempt two']}});
  for (const word of ['needs-owner','attempt one','attempt two','--update npm:test@1']) assert.ok(lines.join('\n').includes(word),word);
});

test('inventory identifies declined versions and their recorded decision', async () => {
  const {formatInventory} = await import('./deps-triage.mjs');
  const key = 'npm:lib@3';
  const lines = formatInventory({status:'ok',repository:'example/repo',pullRequests:[{number:8,title:'Update lib',checkState:'red',failingChecks:[],updateKeys:[key]}],updates:[{key,class:'major',cooling:false}]},{[key]:{declined:true,citedPath:'docs/hold.md'}});
  assert.match(lines.join('\n'),/declined.*docs\/hold.md/);
});

test('CLI rejects overlapping scopes and refuses scheduled work without a pilot',async t=>{
  const {deps}=await fixture(t);
  await assert.rejects(main(['run','--all','--repo','example/complete'],deps),/scope|combine/i);
  await assert.rejects(main(['run','--all','--pilot'],deps),/pilot.*start/i);
});

test('the normal run-all entry point records both successful and blocked configured repositories',async t=>{
  const {deps,lines}=await fixture(t);
  const gh=async()=>JSON.stringify({data:{repository:{pullRequests:{nodes:[],pageInfo:{hasNextPage:false,endCursor:null}}}}});
  let notifications=0;
  const passDependencies={notify:async()=>{notifications++;return {ok:true};}};
  assert.equal(await main(['--','run','--all'],{...deps,gh,passDependencies}),1);
  const summary=JSON.parse(lines[0]);
  assert.deepEqual(summary.repositories.map(row=>row.status),['no-change','blocked(checkout)']);
  assert.equal(notifications,1);
});

test('standalone inventory preserves repeated same-day pilot sightings',async t=>{
  const {state,deps}=await fixture(t);
  const {randomUUID}=await import('node:crypto');
  const {readdir}=await import('node:fs/promises');
  const pilotId=randomUUID();
  const repositories=['example/complete','example/second','example/third'];
  await writeFile(join(state,'pilot.json'),JSON.stringify({
    pilotId,startAt:'2026-12-01T00:00:00Z',endAt:'2026-12-22T00:00:00Z',repositories,
    thresholds:{maxSafetyEvents:0,minIntegratedShare:0.5,maxMeanUsd:10,totalUsd:150},budgets:{dailyUsd:30,routineUsd:5,majorUsd:15},
    baseline:repositories.map(repository=>({repository,inventory:{repository,status:'ok'},closed:[]}))
  }),{mode:0o600});
  const gh=async()=>JSON.stringify({data:{repository:{pullRequests:{nodes:[],pageInfo:{hasNextPage:false,endCursor:null}}}}});
  for(let i=0;i<2;i++) await main(['inventory'],{...deps,gh});
  const dir=join(state,'pilot-inventories',pilotId);
  const names=await readdir(dir);
  assert.equal(names.length,2);
  assert.equal(JSON.parse(await readFile(join(dir,names[0]))).repository,'example/complete');
});

test('ledger status and pilot reporting remain available when the fleet config is missing',async t=>{
  const {state,deps}=await fixture(t);
  await rm(join(state,'config.json'));
  assert.equal(await main(['status'],deps),0);
  await assert.rejects(main(['pilot','report'],deps),/pilot.*start|pilot record/i);
});

test('ordinary runs cover the fleet and charge enrolled repositories only during their pilot window',async t=>{
  const {state,deps} = await fixture(t);
  const {randomUUID} = await import('node:crypto');
  const pilotId = randomUUID(), repositories = ['example/complete','example/second','example/third'];
  await writeFile(join(state,'pilot.json'),JSON.stringify({
    pilotId,startAt:'2026-12-01T00:00:00Z',endAt:'2026-12-22T00:00:00Z',repositories,
    thresholds:{maxSafetyEvents:0,minIntegratedShare:0.5,maxMeanUsd:10,totalUsd:7},budgets:{dailyUsd:30,routineUsd:5,majorUsd:15},
    baseline:repositories.map(repository=>({repository,inventory:{repository,status:'ok'},closed:[]}))
  }),{mode:0o600});
  const calls = [];
  const passDependencies = {track:async()=>[],reconcile:async()=>{},notify:async()=>({ok:true}),
    inventory:async repo=>({repository:repo.slug,status:'ok',updates:[],pullRequests:[]}),
    run:async ({repo,pilotId,remainingBudget})=>{
      calls.push([repo.slug,pilotId,await remainingBudget()]); return {runs:[],queued:[],skipped:[]};
    }};
  const run = now => main(['run','--all'],{...deps,now,passDependencies});
  await run(deps.now);
  assert.deepEqual(calls.splice(0),[['example/complete',pilotId,7],['example/missing',null,Infinity]]);
  const after = ()=>new Date('2026-12-23');
  await run(after);
  assert.deepEqual(calls.splice(0),[['example/complete',null,Infinity],['example/missing',null,Infinity]]);
  await assert.rejects(main(['run','--all','--pilot'],{...deps,now:after,passDependencies}),/window/i);
  assert.deepEqual(calls,[]);
  const {createLedger} = await import('./deps-triage-ledger.mjs');
  const gh = async()=>JSON.stringify({data:{repository:{pullRequests:{nodes:[],pageInfo:{hasNextPage:false}}}}});
  assert.equal(await main(['run','--repo','example/complete'],{...deps,now:after,gh}),0);
  assert.equal((await createLedger(state).listRuns())[0].pilotId ?? null,null);
});

test('control via the CLI refuses unknown or blocked checkouts before touching Docker',async t=>{
  const {deps} = await fixture(t);
  await assert.rejects(main(['control','--repo','example/unknown'],deps),/configured slug/);
  await assert.rejects(main(['control','--repo','example/missing'],deps),/checkout|ENOENT/i);
});
