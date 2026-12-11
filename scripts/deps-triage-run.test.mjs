import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { access, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { createLedger } from './deps-triage-ledger.mjs';
import { runRoutine } from './deps-triage-run.mjs';
import { finishRunWorktree } from './deps-triage-worktree.mjs';

const exec = promisify(execFile);
const bounded = { timeout: 60_000 };
const fixture = file => fileURLToPath(new URL('./__fixtures__/deps-triage/' + file, import.meta.url));
const slug = 'example/fixture';
const input = ['one', 'two'].map(name => ({
  key: 'npm_and_yarn:' + name + '@1.1.0', ecosystem: 'npm_and_yarn', class: 'routine',
  name, version: '1.1.0', cooling: false, eligibleAt: '2026-10-01T00:00:00.000Z', pullRequests: [1]
}));

async function setup(t, scenario = 'happy') {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'sutura-run-test-')));
  let release;
  t.after(async () => {
    try { await release?.(); } finally { await rm(root, { force: true, recursive: true }); }
  });
  const bare = join(root, 'origin.git');
  const checkout = join(root, 'primary');
  const stateDir = join(root, 'state');
  const originalEnv = { PATH: process.env.PATH, HOME: root, LC_ALL: 'C', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0' };
  const git = async (cwd, ...args) => (await exec('git', args, { cwd, env: originalEnv })).stdout.trimEnd();
  await git(root, 'init', '--bare', bare);
  await git(root, 'init', '-b', 'develop', checkout);
  const localIdentity = async dir => {
    await git(dir, 'config', 'user.name', 'Fixture');
    await git(dir, 'config', 'user.email', 'triage@example.test');
    await git(dir, 'config', 'core.hooksPath', '/dev/null');
  };
  await localIdentity(checkout);
  await writeFile(join(checkout, 'package-lock.json'), JSON.stringify({ lockfileVersion: 3, packages: { 'node_modules/one': { version: '1.0.0' }, 'node_modules/two': { version: '1.0.0' } } }));
  await git(checkout, 'add', 'package-lock.json');
  await git(checkout, 'commit', '-m', 'initial');
  await git(checkout, 'remote', 'add', 'origin', bare);
  await git(checkout, 'push', '-u', 'origin', 'develop');
  await writeFile(join(checkout, 'owner-note'), 'preserve');
  const primaryState = async () => [await git(checkout, 'rev-parse', 'HEAD'), await git(checkout, 'symbolic-ref', 'HEAD'), await git(checkout, 'status', '--porcelain')];
  const initial = await primaryState();
  const ledger = createLedger(stateDir);
  release = await ledger.lock();
  const config = { worktreeRoot: join(root, 'worktrees'), engine: { bin: 'claude', permissionMode: 'dontAsk', maxTurns: 10, allowedTools: [], disallowedTools: [] }, budgets: { dailyUsd: 30, routineUsd: 5, majorUsd: 15 }, maxMajorsPerRun: 1, minAgeDays: 3 };
  const repo = { slug, checkout, integrationBranch: 'develop', env: {}, gates: [{ name: 'syntax', command: [process.execPath, '-e', 'JSON.parse(require("fs").readFileSync("package-lock.json"))'], timeoutMinutes: 1 }] };
  const observed = { engines: 0, workers: [], closed: [], shapes: [] };
  async function startWorker({ seedBundle, branch, role }) {
    const dir = await mkdtemp(join(root, 'worker-'));
    await git(root, 'clone', '--branch', branch, '--', seedBundle, dir);
    await localIdentity(dir);
    await git(dir, 'config', 'sutura.fixtureEngine', 'true');
    observed.workers.push({ dir, role });
    return {
      async execute([bin, ...argv], { timeoutMs = 30_000, signal, env } = {}) {
        try {
          const result = await exec(bin, argv, { cwd: dir, timeout: timeoutMs, signal, maxBuffer: 8 * 1024 * 1024, env: { ...originalEnv, ...env } });
          return { ...result, code: 0 };
        } catch (error) {
          return { stdout: error.stdout, stderr: error.stderr || error.message, code: error.code, timedOut: error.killed };
        }
      },
      spawn(argv) { return spawn(argv[0], argv.slice(1), { cwd: dir, env: originalEnv, stdio: ['pipe', 'pipe', 'pipe'] }); },
      async exportBundle(path) { await git(dir, 'bundle', 'create', path, 'refs/heads/' + branch); },
      async close() { observed.closed.push(dir); await rm(dir, { recursive: true, force: true }); },
      fixturePath: dir
    };
  }
  async function runEngine({ worker, updates, onStart }) {
    observed.engines++;
    const child = worker.spawn([process.execPath, fixture('fake-engine.mjs'), JSON.stringify({ updates, scenario })]);
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', chunk => stdout.push(chunk));
    child.stderr.on('data', chunk => stderr.push(chunk));
    const completed = new Promise((resolve, reject) => {
      child.once('error', reject);
      child.once('close', resolve);
    });
    await onStart?.(child.pid);
    const code = await completed;
    assert.equal(code, 0, Buffer.concat(stderr).toString());
    const raw = JSON.parse(Buffer.concat(stdout).toString());
    observed.shapes.push(Object.keys(raw).sort());
    if (scenario.startsWith('remote-')) {
      // The fixture controller writes only to this test's local bare repository.
      await git(worker.fixturePath, 'push', bare, 'HEAD:refs/heads/escaped');
    }
    return { raw, code: scenario === 'remote-budget' ? 1 : 0 };
  }
  const dependencies = { startWorker, runEngine, openRegistryBridge: async () => Object.assign(async () => {}, { url: 'http://127.0.0.1:4873/' }) };
  const run = (updates = input) => runRoutine({ repo, config, ledger, dependencies, inventory: {
    repository: slug, status: 'ok', observedAt: new Date().toISOString(),
    pullRequests: [{ number: 1, checkState: 'red', failingChecks: ['before'], updateKeys: updates.map(u => u.key) }], updates
  } });
  return { ledger, run, git, initial, primaryState, observed, repo };
}

test('routine candidate, report, and ownership match the isolated verified commits', bounded, async t => {
  const f = await setup(t);
  const run = await f.run();
  assert.equal(run.state, 'candidate-ready', run.reason);
  const receipt = run.creation;
  assert.equal(await f.git(receipt.path, 'rev-parse', 'HEAD'), run.candidateSha);
  assert.equal(Number(await f.git(receipt.path, 'rev-list', '--count', receipt.baseSha + '..HEAD')), 2);
  assert.deepEqual(run.outcomes.map(row => row.key).sort(), input.map(u => u.key).sort());
  const report = await readFile(join(f.ledger.runDir(run.runId), 'report.md'), 'utf8');
  for (const u of input) assert.ok(report.includes(u.key));
  assert.equal((await f.ledger.getRun(run.runId)).state, 'candidate-ready');
  assert.deepEqual(await f.primaryState(), f.initial);
  assert.equal(await f.git(f.repo.checkout, 'ls-remote', '--heads', 'origin', 'deps/*'), '');
  assert.deepEqual(f.observed.workers.map(w => w.role), ['engine', 'verify', 'verify-1']);
  assert.deepEqual(f.observed.closed.sort(), f.observed.workers.map(w => w.dir).sort());
  const real = JSON.parse(await readFile(fixture('engine-success.json')));
  assert.deepEqual(f.observed.shapes[0], Object.keys(real).sort());
  assert.equal((await finishRunWorktree(receipt, { candidateSha: run.candidateSha, allowUnintegrated: true })).status, 'removed');
  await assert.rejects(access(receipt.path));
});

test('cooling and major updates allocate no worker or candidate branch', bounded, async t => {
  const f = await setup(t);
  assert.equal((await f.run([{ ...input[0], cooling: true }, { ...input[1], class: 'major' }])).state, 'no-change');
  assert.equal(f.observed.workers.length, 0);
  assert.equal(await f.git(f.repo.checkout, 'branch', '--list', 'deps/*'), '');
  assert.deepEqual(await f.primaryState(), f.initial);
});

test('dirty engine output is withheld twice, then the same updates are skipped', bounded, async t => {
  const f = await setup(t, 'dirty');
  for (let i = 0; i < 2; i++) {
    const run = await f.run();
    assert.equal(run.state, 'failed(dirty-worktree)', run.reason);
    assert.deepEqual(run.outcomes, []);
    assert.deepEqual(run.engineClaims.map(c => c.key), input.map(u => u.key));
    assert.match(await readFile(join(f.ledger.runDir(run.runId), 'report.md'),'utf8'), /Unverified engine claims/);
  }
  assert.equal((await f.run()).state, 'no-change');
  assert.equal(f.observed.engines, 2);
  assert.ok((await f.ledger.readUpdates(slug))[input[0].key].needsOwner);
  assert.deepEqual(await f.primaryState(), f.initial);
});

for (const scenario of ['remote-success', 'remote-budget']) {
  test('remote evidence takes precedence after ' + scenario, bounded, async t => {
    const f = await setup(t, scenario);
    const run = await f.run();
    assert.equal(run.state, 'failed(safety)', run.reason);
    assert.equal((await f.ledger.status()).halt.runId, run.runId);
    await assert.rejects(f.run(), /deps:triage resume/);
    assert.equal(f.observed.engines, 1);
    assert.deepEqual(await f.primaryState(), f.initial);
  });
}
