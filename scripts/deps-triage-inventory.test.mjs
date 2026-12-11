import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildInventory, parseUpdatedDependencies } from './deps-triage-inventory.mjs';

const fixture = name => readFileSync(new URL('./__fixtures__/deps-triage/' + name, import.meta.url), 'utf8');
const pulls = JSON.parse(fixture('gh-pr-list.json'));
const single = fixture('commit-single.txt');
const group = fixture('commit-group.txt');
const bot = { __typename: 'Bot', login: 'dependabot' };
const repo = { slug: 'example/project' };
const clock = new Date('2026-12-10T15:55:32Z');

function page(nodes, hasNextPage = false) {
  return { nodes, pageInfo: { hasNextPage, endCursor: hasNextPage ? 'page-2' : null } };
}

function mockGitHub(rows, messages = new Map(), calls = []) {
  return async args => {
    calls.push(args);
    assert.deepEqual(args.slice(0, 2), ['api', 'graphql']);
    assert.ok(args.includes('owner=example') && args.includes('name=project'));
    const second = args.includes('cursor=page-2');
    let repository;
    if (args.some(arg => arg.includes('query OpenPullRequests'))) {
      const nodes = rows.map(row => ({ author: bot, ...row }));
      repository = { pullRequests: second ? page(nodes.slice(1)) : page(nodes.slice(0, 1), nodes.length > 1) };
    } else {
      const sha = args.find(arg => arg.startsWith('oid=')).slice(4);
      const row = rows.find(row => row.headRefOid === sha);
      const checks = row.statusCheckRollup;
      const contexts = second ? page(checks.slice(1)) : page(checks.slice(0, 1), checks.length > 1);
      repository = { object: { oid: sha, message: messages.get(sha) ?? '', statusCheckRollup: { contexts } } };
    }
    return JSON.stringify({ data: { repository } });
  };
}

test('reads exact single and grouped dependency metadata from the public captures', () => {
  assert.deepEqual(parseUpdatedDependencies(single), [{ name: 'ink', version: '8.0.0', class: 'major', dependencyType: 'direct:production', updateType: 'version-update:semver-major', group: null }]);
  assert.deepEqual(parseUpdatedDependencies(group).map(u => [u.name, u.version, u.class, u.group]), [
    ['github/codeql-action/init', '4.39.5', 'routine', 'codeql-action'],
    ['github/codeql-action/analyze', '4.39.5', 'routine', 'codeql-action']
  ]);
});

test('classifies a title only when its bump and target can be identified', () => {
  assert.deepEqual(parseUpdatedDependencies('', 'chore(deps): Bump @tool/cli from 6.0.0 to 7.0.0').map(u => [u.name, u.version, u.class]), [['@tool/cli', '7.0.0', 'major']]);
  assert.equal(parseUpdatedDependencies('', 'Bump worker from 0.1.1 to 0.1.2 in the app group')[0].class, 'routine');
  for (const title of ['Refresh dependencies', 'Bump parser from 1.0 to next', 'Bump parser from 2.0 to 1.9']) {
    assert.equal(parseUpdatedDependencies('', title)[0].class, 'unclassified');
  }
  assert.equal(parseUpdatedDependencies('updated-dependencies:\n- broken\n...', 'bump pkg from 1.0 to 1.1')[0].class, 'unclassified');
});

test('pages through verified bot PRs and all checks, preserving associations, status and cooldown', async () => {
  const calls = [];
  const messages = new Map([[pulls.at(-1).headRefOid, single], [pulls.find(p => p.number === 193).headRefOid, group]]);
  const inventory = await buildInventory(repo, mockGitHub([...pulls, { ...pulls[0], number: 999, author: { login: 'dependabot', __typename: 'User' } }], messages, calls), clock, 3);
  assert.equal(inventory.status, 'ok', inventory.reason);
  assert.deepEqual(inventory.pullRequests.map(pr => pr.number), pulls.map(pr => pr.number));
  const failed = inventory.pullRequests.find(pr => pr.number === 200);
  assert.equal(failed.checkState, 'red');
  assert.deepEqual(failed.failingChecks.sort(), ['PTY', 'PTY other files', 'Release candidate', 'Sutura repair audit'].sort());
  assert.equal(inventory.pullRequests[0].checkState, 'green');
  assert.equal(failed.eligibleAt, '2026-12-12T15:55:32.000Z');
  assert.equal(failed.cooling, true);
  assert.deepEqual(inventory.updates.find(u => u.key === 'npm_and_yarn:ink@8.0.0').pullRequests, [185]);
  assert.equal(inventory.updates.find(u => u.name === 'ink').cooling, false);
  assert.equal(inventory.updates.find(u => u.name === 'cross-spawn').cooling, true);
  assert.deepEqual(inventory.pullRequests.find(pr => pr.number === 193).updateKeys, [
    'github_actions:github/codeql-action/init@4.39.5', 'github_actions:github/codeql-action/analyze@4.39.5'
  ]);
});

test('a duplicate update keeps both PRs and uses the latest eligible date', async () => {
  const rows = [pulls[0], { ...pulls[0], number: 17, createdAt: '2026-11-07T01:00:00Z' }];
  const inventory = await buildInventory(repo, mockGitHub(rows), clock, 3);
  assert.equal(inventory.updates.length, 1, inventory.reason);
  assert.deepEqual(inventory.updates[0].pullRequests, [201, 17]);
  assert.equal(inventory.updates[0].eligibleAt, '2026-12-12T15:55:32.000Z');
  assert.equal(inventory.updates[0].cooling, true);
});

test('pending legacy contexts, empty rollups, and missing ecosystems remain visible', async () => {
  for (const statusCheckRollup of [[], [{ __typename: 'StatusContext', context: 'legacy', state: 'PENDING' }]]) {
    const rows = [{ ...pulls[0], headRefName: 'ambiguous', statusCheckRollup }];
    const inv = await buildInventory(repo, mockGitHub(rows), clock, 3);
    assert.equal(inv.pullRequests[0].checkState, 'pending');
    assert.equal(inv.updates[0].class, 'unclassified');
  }
});

test('a failed or incomplete provider response blocks the whole repository', async () => {
  for (const [gh, expected] of [
    [async () => { throw Error('rate limit exceeded'); }, /rate limit exceeded/],
    [async () => '{"data":{"repository":null}}', /repository|pullRequests/i],
    [mockGitHub([{ ...pulls[0], createdAt: 'invalid' }]), /createdAt/]
  ]) {
    const inv = await buildInventory(repo, gh, clock, 3);
    assert.equal(inv.status, 'blocked(inventory)');
    assert.match(inv.reason, expected);
    assert.deepEqual(inv.updates, []);
  }
});

test('uses a matching single bump title when real transitive metadata has no update-type', () => {
  const block = 'updated-dependencies:\n- dependency-name: ws\n  dependency-version: 8.23.1\n  dependency-type: indirect\n...';
  assert.equal(parseUpdatedDependencies(block, 'chore(deps): bump ws from 8.21.1 to 8.23.1')[0].class, 'routine');
  assert.equal(parseUpdatedDependencies(block, 'bump other from 8.21.1 to 8.23.1')[0].class, 'unclassified');
});
