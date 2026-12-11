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
