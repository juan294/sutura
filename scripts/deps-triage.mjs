#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { lstat, mkdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { loadConfig } from './deps-triage-config.mjs';
import { buildInventory } from './deps-triage-inventory.mjs';
import { writePrivateAtomic } from './fleet-incident-queue.mjs';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const exec = promisify(execFile);

async function ghRead(argv) {
  const { stdout } = await exec('gh', argv, { timeout: 90_000, maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

export function formatInventory(inventory) {
  if (inventory.status !== 'ok') return [inventory.repository + ' ' + inventory.status + ' ' + inventory.reason];
  const lines = [inventory.repository + ' ' + inventory.pullRequests.length + ' pull requests, ' + inventory.updates.length + ' updates'];
  const updates = new Map(inventory.updates.map(update => [update.key, update]));
  for (const pr of inventory.pullRequests) {
    const failures = pr.failingChecks.length ? ' (' + pr.failingChecks.join(', ') + ')' : '';
    lines.push('  #' + pr.number + ' ' + pr.checkState + failures + ' ' + pr.title);
    for (const key of pr.updateKeys) {
      const update = updates.get(key);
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
  if (command !== 'inventory' || extra.length) throw new Error('Usage: deps:triage -- inventory');
  const stateDir = join(root, '.sutura', 'deps-triage');
  if (!(await lstat(join(root, '.sutura'))).isDirectory()) throw new Error('.sutura must be a directory');
  await requirePrivateDirectory(stateDir);
  const configPath = join(stateDir, 'config.json');
  const configInfo = await lstat(configPath);
  if (!configInfo.isFile() || (configInfo.mode & 0o077)) {
    throw new Error(configPath + ' must be a private regular file (mode 0600)');
  }
  const config = await loadConfig(configPath);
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
    for (const line of formatInventory(inventory)) output(line.replace(/[\x00-\x1f\x7f-\x9f]/gu, ' '));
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
