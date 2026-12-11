#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { lstat, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { loadConfig } from './deps-triage-config.mjs';
import { skipReason } from './deps-triage-plan.mjs';
import { buildInventory } from './deps-triage-inventory.mjs';
import { writePrivateAtomic } from './fleet-incident-queue.mjs';

import { createLedger } from './deps-triage-ledger.mjs';
import { finishRunWorktree } from './deps-triage-worktree.mjs';
import { renderRun } from './deps-triage-report.mjs';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const exec = promisify(execFile);

async function ghRead(argv) {
  const { stdout } = await exec('gh', argv, { timeout: 90_000, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export function formatInventory(inventory, attempts = {}) {
  if (inventory.status !== 'ok') return [inventory.repository + ' ' + inventory.status + ' ' + inventory.reason];
  const lines = [inventory.repository + ' ' + inventory.pullRequests.length + ' pull requests, ' + inventory.updates.length + ' updates'];
  const updates = new Map(inventory.updates.map(update => [update.key, update]));
  for (const pr of inventory.pullRequests) {
    const failures = pr.failingChecks.length ? ' (' + pr.failingChecks.join(', ') + ')' : '';
    lines.push('  #' + pr.number + ' ' + pr.checkState + failures + ' ' + pr.title);
    for (const key of pr.updateKeys) {
      const update = updates.get(key);
      const entry = attempts[key];
      const reason = skipReason(update,entry);
      if (reason === 'declined') {
        lines.push('    ' + key + ' declined at ' + update.version + ' · ' + entry.citedPath);
        continue;
      }
      if (reason === 'needs-owner') {
        lines.push('    ' + key + ' needs-owner · ' + entry.reasons.join(' / ') + ' · deps:triage -- retry --repo ' + inventory.repository + ' --update ' + key);
        continue;
      }
      const readiness = update.class === 'unclassified' ? 'needs classification'
        : update.cooling ? 'cooling until ' + update.eligibleAt : 'ready';
      lines.push('    ' + key + ' ' + update.class + ' ' + readiness);
    }
  }
  return lines;
}

async function requirePrivateDirectory(path) {
  const info = await lstat(path);
  if (!info.isDirectory() || (info.mode & 0o077)) {
    throw new Error(path + ' must be a private directory (mode 0700)');
  }
}

export async function main(args, {
  root = repositoryRoot, gh = ghRead, now = () => new Date(), output = console.log,
} = {}) {
  const [command, ...extra] = args[0] === '--' ? args.slice(1) : args;
  const { values, positionals } = parseArgs({args:extra,allowPositionals:true,options:{
    repo:{type:'string'},class:{type:'string'},update:{type:'string'},reason:{type:'string'},
  }});
  const flags = Object.keys(values);
  const supported = {inventory:[],status:[],run:['repo','class','update'],finish:[],resume:['reason'],retry:['repo','update']};
  if (!Object.hasOwn(supported,command) || flags.some(key => !supported[command].includes(key)) ||
      positionals.length !== (command === 'finish' ? 1 : 0)) throw new Error('Usage: deps:triage -- inventory | status | run --repo SLUG [--class routine|major] [--update KEY] | finish ID | resume --reason TEXT | retry --repo SLUG --update KEY');

  const stateDir = join(root, '.sutura', 'deps-triage');
  if (!(await lstat(join(root, '.sutura'))).isDirectory()) throw new Error('.sutura must be a directory');
  await requirePrivateDirectory(stateDir);
  const configPath = join(stateDir, 'config.json');
  const configInfo = await lstat(configPath);
  if (!configInfo.isFile() || (configInfo.mode & 0o077)) {
    throw new Error(configPath + ' must be a private regular file (mode 0600)');
  }
  const config = await loadConfig(configPath);
  const ledger = createLedger(stateDir,{now});
  if (command === 'status') { output(JSON.stringify(await ledger.status(),null,2)); return 0; }
  if (command !== 'inventory') {
    const release = await ledger.lock();
    try {
      if (command === 'resume') { await ledger.resume(values.reason); return 0; }
      if (command === 'finish') {
        await ledger.getRun(positionals[0]); // Reject unknown IDs before examining other runs.
        await ledger.recover();
        const run = await ledger.getRun(positionals[0]);
        const { reconcileRunWorkers } = await import('./deps-triage-recovery.mjs');
        await reconcileRunWorkers(ledger,run);
        if (!run.creation || run.cleanup?.status === 'removed') { output('No recorded worktree to remove'); return 0; }
        const cleanup = await finishRunWorktree(run.creation,{candidateSha:run.candidateSha,allowUnintegrated:true});
        await ledger.updateRun(run.runId,{cleanup});
        output(JSON.stringify(cleanup));
        return cleanup.status === 'removed' ? 0 : 1;
      }
      const repo = config.repositories.find(item => item.slug === values.repo);
      if (!repo) throw new Error('Supply --repo with a configured slug');
      if (command === 'retry') {
        if (!values.update) throw new Error('Supply --update with an exact update key');
        const cleared = await ledger.retry(repo.slug,values.update);
        output(cleared ? 'Retry mark cleared' : 'No retry mark for that update'); return cleared ? 0 : 1;
      }
      await ledger.assertRunnable();
      const { reconcileInterrupted } = await import('./deps-triage-recovery.mjs');
      await reconcileInterrupted(ledger);
      const inventory = repo.status === 'blocked(checkout)' ? {status:repo.status,reason:repo.reason,updates:[]} : await buildInventory(repo,gh,now(),config.minAgeDays);
      const { runRepository } = await import('./deps-triage-run.mjs');
      const {runs,skipped} = await runRepository({repo,config,ledger,inventory,options:values});
      for (const run of runs) output(renderRun(run));
      return runs.every(run => ['candidate-ready','no-change','declined'].includes(run.state)) && !skipped.some(row => row.reason === 'budget') ? 0 : 1;
    } finally { await release(); }
  }
  const observed = now();
  const day = observed.toISOString().slice(0, 10);
  const inventoryRoot = join(stateDir, 'inventory');
  const directory = join(inventoryRoot, day);
  for (const path of [inventoryRoot, directory]) {
    await mkdir(path, { recursive: true, mode: 0o700 });
    await requirePrivateDirectory(path);
  }
  let succeeded = 0;
  for (const repo of config.repositories) {
    const inventory = repo.status === 'blocked(checkout)'
      ? { repository: repo.slug, status: repo.status, reason: repo.reason, observedAt: observed.toISOString() }
      : await buildInventory(repo, gh, observed, config.minAgeDays);
    const filename = repo.slug.replace('/', '__') + '.json';
    await writePrivateAtomic(join(directory, filename), inventory);
    const attempts = await ledger.readUpdates(repo.slug);
    for (const line of formatInventory(inventory,attempts)) output(line.replace(/[\x00-\x1f\x7f-\x9f]/gu, ' '));
    if (inventory.status === 'ok') succeeded++;
  }
  return succeeded ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
