import { execFile } from 'node:child_process';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { interpretEngine, runEngine } from './deps-triage-engine.mjs';
import { openRegistryBridge } from './deps-triage-registry.mjs';
import { writeReport } from './deps-triage-report.mjs';
import { remoteViolations, resolvePublishedPin, snapshotRemote, verifyRun } from './deps-triage-verify.mjs';
import { startWorker } from './deps-triage-worker.mjs';
import { createRunWorktree, fetchBase, importCandidateBundle, writeSeedBundle } from './deps-triage-worktree.mjs';
import { writePrivateAtomic } from './fleet-incident-queue.mjs';

const image = 'node@sha256:2eff7bfe375e165896a9398f15ec98647a1882909c9fb31fca16dd3e1dfe3624';
const exec = promisify(execFile);
const cwd = '/work/repo';

async function primaryState(path) {
  const git = async (...argv) => (await exec('git',['-c','core.fsmonitor=false',...argv],{cwd:path,env:{...process.env,GIT_OPTIONAL_LOCKS:'0'}})).stdout;
  return {head:(await git('rev-parse','HEAD')).trim(),branch:(await git('rev-parse','--abbrev-ref','HEAD')).trim(),status:await git('status','--porcelain=v1','-z')};
}

async function workerGit(worker,...argv) {
  const r = await worker.execute(['git',...argv],{cwd,timeoutMs:60_000});
  if (r.code !== 0) throw new Error('Worker Git read failed: ' + r.stderr);
  return r.stdout.trimEnd();
}

async function provision(options,dependencies,resources) {
  const worker = await dependencies.startWorker(options);
  let stopBridge;
  async function close() {
    try { if (stopBridge) await stopBridge(); }
    finally {
      try { await worker.close(); resources.push(options.role + ' worker removed'); }
      catch (error) { resources.push(options.role + ' worker cleanup failed: ' + error.message); throw error; }
    }
  }
  try {
    if (options.role !== 'verify') {
      stopBridge = await dependencies.openRegistryBridge(worker.spawn);
      if (options.repo.install) {
        const result = await worker.execute(options.repo.install,{cwd,timeoutMs:30*60_000});
        await writePrivateAtomic(join(options.runDir,'install-' + options.role + '.json'),result);
        if (result.code !== 0) throw new Error(options.role + ' install failed: ' + result.stderr.slice(-1800));
      }
    }
    return {worker,close};
  } catch (error) { await close(); throw error; }
}

async function withWorker(options,deps,resources,callback) {
  const handle = await provision(options,deps,resources);
  try { return await callback(handle.worker); }
  finally { await handle.close(); }
}

async function verifyFrozen(options,deps,resources,checks) {
  let gate, count = 0;
  async function prepareGate() {
    if (!gate) gate = await provision({...options,role:'verify-' + (++count)},deps,resources);
  }
  async function executeGate(argv,params) {
    await prepareGate();
    const result = await gate.worker.execute(argv,params);
    if (result.timedOut) {
      await gate.close();
      gate = null;
    }
    return result;
  }
  try {
    return await withWorker({...options,role:'verify'},deps,resources,worker =>
      verifyRun({...checks,expectedSha:options.baseSha,execute:worker.execute,beforeGates:prepareGate,executeGate}));
  } finally { if (gate) await gate.close(); }
}

export async function runRoutine({repo,config,ledger,inventory,dependencies = {}}) {
  await ledger.assertRunnable();
  const deps = {startWorker,openRegistryBridge,runEngine,...dependencies};
  const index = await ledger.readUpdates(repo.slug);
  const routine = inventory.updates.filter(u => u.class === 'routine' && !u.cooling);
  const needsOwner = routine.filter(u => index[u.key]?.needsOwner).map(u => u.key);
  const updates = routine.filter(u => !index[u.key]?.needsOwner && !index[u.key]?.declined);
  const run = await ledger.createRun({repository:repo.slug,updates,needsOwner,class:'routine'});
  const dir = ledger.runDir(run.runId);
  await writePrivateAtomic(join(dir,'inventory.json'),inventory);
  async function finish(result) {
    await ledger.updateRun(run.runId,result);
    const attempts = await ledger.readUpdates(repo.slug);
    const saved = await ledger.updateRun(run.runId,{attempts,needsOwner:Object.keys(attempts).filter(key => attempts[key].needsOwner)});
    await writeReport(dir,saved);
    return saved;
  }
  if (inventory.status !== 'ok') return finish({state:inventory.status,reason:inventory.reason});
  if (!updates.length) return finish({state:'no-change',reason:'No eligible routine updates'});
  const resources = [];
  let verdict = {state:'failed(incomplete)'};
  let before, primary, creation, baseSha, candidateSha, costUsd = null, commits = [], outcomes = [], notes = '', denials = [], exported = false;
  const branch = 'deps/triage-' + run.runId;
  const seedBundle = join(dir,'seed.bundle');
  const candidateBundle = join(dir,'candidate.bundle');
  try {
    primary = await primaryState(repo.checkout);
    before = await snapshotRemote(repo.checkout);
    await writePrivateAtomic(join(dir,'remote-before.json'),before);
    const preexisting = remoteViolations(before,before,[]);
    if (preexisting.length) throw new Error(preexisting.join(', '));
    baseSha = await fetchBase(repo);
    await ledger.updateRun(run.runId,{baseSha,branch,intended:{path:join(config.worktreeRoot,run.runId),branch,baseSha,checkout:repo.checkout}});
    creation = await createRunWorktree({repo,worktreeRoot:config.worktreeRoot,runId:run.runId,branch,baseSha});
    await ledger.updateRun(run.runId,{state:'worktree-created',creation,baseSha,branch,worktree:creation.path});
    await writeSeedBundle(creation,seedBundle);
    const shared = {repo,runId:run.runId,runDir:dir,branch,image};
    verdict = await withWorker({...shared,role:'engine',seedBundle,baseSha},deps,resources,async worker => {
      const cap = config.budgets.routineUsd;
      try { await ledger.reserve(run.runId,cap,config.budgets.dailyUsd); }
      catch (error) { return {state:'blocked(budget)',reason:error.message}; }
      try {
        const inputs = [];
        for (const update of updates) {
          if (update.ecosystem !== 'github_actions') { inputs.push(update); continue; }
          try { inputs.push({...update,targetSha:await resolvePublishedPin(update)}); }
          catch { inputs.push({...update,pinEvidence:'Tag unavailable. Preserve existing pin strength; drop if the target cannot be proven.'}); }
        }
        const toolTimeoutMs = Math.max(120_000,...repo.gates.map(g => Math.ceil(g.timeoutMinutes * 60_000)));
        const {raw,code} = await deps.runEngine({config:config.engine,cap,updates:inputs,worker,runDir:dir,toolTimeoutMs,
          onStart:pid => ledger.updateRun(run.runId,{state:'engine-running',enginePid:pid})});
        costUsd = Number.isFinite(raw?.total_cost_usd) && raw.total_cost_usd >= 0 ? raw.total_cost_usd : null;
        await ledger.updateRun(run.runId,{state:'verifying',costUsd,engineClaims:raw?.structured_output?.updates ?? []});
        candidateSha = await workerGit(worker,'rev-parse','HEAD');
        denials = raw?.permission_denials ?? [];
        const result = interpretEngine(raw,code,candidateSha !== baseSha);
        if (result.state) return result;
        if (costUsd === null) return {state:'failed(engine-output)',reason:'Missing measured engine usage'};
        outcomes = result.outcomes;
        notes = result.notes;
        if (await workerGit(worker,'symbolic-ref','--short','HEAD') !== branch ||
            await workerGit(worker,'status','--porcelain=v1','-z','--untracked-files=all')) return {state:'failed(dirty-worktree)',reason:'Uncommitted changes or unexpected branch'};
        await worker.exportBundle(candidateBundle);
        exported = true;
        return {state:'verifying'};
      } finally {
        commits = (await workerGit(worker,'rev-list',baseSha + '..HEAD')).split('\n').filter(Boolean);
      }
    });
    if (verdict.state === 'verifying') {
      verdict = await verifyFrozen({...shared,seedBundle:candidateBundle,baseSha:candidateSha},deps,resources,
        {worktree:cwd,branch,baseSha,updates,outcomes,gates:repo.gates,runDir:dir});
    }
  } catch (error) {
    verdict = {state:'failed(incomplete)',reason:error.message};
  }
  if (before) {
    try {
      const after = await snapshotRemote(repo.checkout);
      await writePrivateAtomic(join(dir,'remote-after.json'),after);
      const violations = remoteViolations(before,after,commits);
      if (violations.length) throw new Error(violations.join(', '));
      if (JSON.stringify(await primaryState(repo.checkout)) !== JSON.stringify(primary)) throw new Error('Primary checkout changed during run');
    } catch (error) {
      await ledger.halt(run.runId,error.message);
      verdict = {...verdict,state:'failed(safety)',reason:error.message};
    }
  }
  if (verdict.state === 'candidate-ready') {
    try { await importCandidateBundle(creation,candidateBundle,verdict.candidateSha); }
    catch (error) { verdict = {...verdict,state:'failed(import)',reason:error.message}; }
  }
  const validated = ['candidate-ready','no-change'].includes(verdict.state) ? outcomes : [];
  return finish({...verdict,candidateSha,outcomes:validated,notes,denials,costUsd,resources,commits,
    withheldBundle:exported && verdict.state !== 'candidate-ready' ? candidateBundle : null});
}
