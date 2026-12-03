import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { importFromGitHub, MODULE_RULESET_NAME } from '../lib/github.js';

const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });

const page = (items, next = null, key = 'edges') => ({ pageInfo: { hasNextPage: !!next, endCursor: next }, [key]: items });
const json = (status, body, statusText = '') => ({ ok: status < 400, status, statusText, json: async () => body });

/** Stubs fetch with a handler that receives the query name and variables. */
function stub(handler) {
  const calls = [];
  globalThis.fetch = async (url, init) => {
    const { query, variables } = JSON.parse(init.body);
    const name = query.includes('team(slug') ? (query.includes('members(') ? 'teamMembers' : 'teamRepos')
      : query.includes('membersWithRole') ? 'members' : query.includes('repositories(first:50') ? 'repos' : 'teams';
    calls.push({ url, name, variables, headers: init.headers });
    return handler(name, variables);
  };
  return calls;
}

const org = (conn) => ({ data: { organization: conn } });

test('imports members, repositories with settings, and teams', async () => {
  const calls = stub((name, v) => {
    if (name === 'members') {
      return json(200, org({ membersWithRole: v.cursor
        ? page([{ role: 'MEMBER', node: { login: 'zed', name: null, avatarUrl: null } }])
        : page([{ role: 'ADMIN', node: { login: 'Ann', name: 'Ann A', avatarUrl: 'a.png' } }], 'c1') }));
    }
    if (name === 'repos') {
      return json(200, org({ repositories: page([
        {
          name: 'svc', description: 'Service', visibility: 'INTERNAL', isArchived: false,
          defaultBranchRef: { name: 'develop' }, hasIssuesEnabled: true, hasProjectsEnabled: false, hasWikiEnabled: true,
          mergeCommitAllowed: false, squashMergeAllowed: true, rebaseMergeAllowed: true, autoMergeAllowed: false,
          deleteBranchOnMerge: true, hasVulnerabilityAlertsEnabled: true,
          repositoryTopics: { nodes: [{ topic: { name: 'idp' } }] },
          rulesets: { nodes: [{ databaseId: 9, name: 'other', target: 'BRANCH' }, { databaseId: 5, name: MODULE_RULESET_NAME, target: 'TAG' }, { databaseId: 7, name: MODULE_RULESET_NAME, target: 'BRANCH' }] },
        },
        { name: 'old', isArchived: true },
      ], null, 'nodes') }));
    }
    if (name === 'teams') {
      return json(200, org({ teams: page([
        {
          databaseId: 1, slug: 'eng', name: 'Eng', description: null, privacy: 'VISIBLE', parentTeam: null,
          members: page([{ role: 'MAINTAINER', node: { login: 'ann' } }]),
          repositories: page([{ permission: 'WRITE', node: { name: 'svc' } }, { permission: 'READ', node: { name: 'old' } }, { permission: 'ADMIN', node: { name: 'elsewhere' } }]),
        },
        {
          databaseId: 2, slug: 'sre', name: 'SRE', description: 'Ops', privacy: 'SECRET', parentTeam: { slug: 'eng' },
          members: page([], 'm1'),
          repositories: page([], 'r1'),
        },
      ], null, 'nodes') }));
    }
    if (name === 'teamMembers') {
      return json(200, org({ team: { members: page([{ role: 'MEMBER', node: { login: 'new', name: 'New', avatarUrl: 'n.png' } }, { role: 'MEMBER', node: { login: 'ZED' } }]) } }));
    }
    // inherited grants: same as parent (dropped), higher than parent (kept), only on child (kept), weird permission
    return json(200, org({ team: { repositories: page([
      { permission: 'WRITE', node: { name: 'svc' } },
      { permission: 'MAINTAIN', node: { name: 'old' } },
      { permission: 'TRIAGE', node: { name: 'svc2' } },
    ]) } }));
  });

  const { model, summary } = await importFromGitHub('tok', 'acme');

  assert.equal(calls[0].headers.Authorization, 'bearer tok');
  assert.deepEqual(calls.filter((c) => c.name === 'members').map((c) => c.variables.cursor), [null, 'c1']);
  assert.deepEqual(calls.find((c) => c.name === 'teamMembers').variables, { org: 'acme', slug: 'sre', cursor: null });

  assert.equal(model.settings.owner, 'acme');
  assert.deepEqual(model.members.map((m) => [m.login, m.orgRole, m.name, m.avatar]), [
    ['Ann', 'admin', 'Ann A', 'a.png'], ['new', 'member', 'New', 'n.png'], ['zed', 'member', '', ''],
  ]);
  assert.ok(model.members.every((m) => m.imported && !m.managed));

  const [old, svc] = model.repos;
  assert.equal(old.name, 'old');
  assert.equal(old.archived, true);
  assert.equal(old.visibility, 'private');
  assert.deepEqual(old.settings, {
    defaultBranch: 'main', hasIssues: false, hasProjects: false, hasWiki: false, allowMergeCommit: false, allowSquashMerge: false,
    allowRebaseMerge: false, allowAutoMerge: false, deleteBranchOnMerge: false, vulnerabilityAlerts: false, topics: [], ruleset: false, rulesetId: null,
  });
  assert.deepEqual(svc, {
    key: 'svc', name: 'svc', description: 'Service', visibility: 'internal', managed: true, imported: true, archived: false,
    settings: {
      defaultBranch: 'develop', hasIssues: true, hasProjects: false, hasWiki: true, allowMergeCommit: false, allowSquashMerge: true,
      allowRebaseMerge: true, allowAutoMerge: false, deleteBranchOnMerge: true, vulnerabilityAlerts: true, topics: ['idp'], ruleset: true, rulesetId: '7',
    },
  });

  const [eng, sre] = model.teams;
  assert.deepEqual(eng, {
    key: 'eng', id: '1', slug: 'eng', name: 'Eng', description: '', privacy: 'closed', parent: null, imported: true,
    members: [{ login: 'ann', role: 'maintainer', imported: true }],
    repos: [{ repo: 'svc', permission: 'push', imported: true }, { repo: 'old', permission: 'pull', imported: true }],
  });
  assert.equal(sre.privacy, 'secret');
  assert.equal(sre.parent, 'eng');
  assert.equal(sre.description, 'Ops');
  assert.deepEqual(sre.members.map((m) => [m.login, m.role]), [['new', 'member'], ['ZED', 'member']]);
  // svc at the same level as the parent is inherited, so dropped; svc2 is not a known repository
  assert.deepEqual(sre.repos, [{ repo: 'old', permission: 'maintain', imported: true }]);

  assert.deepEqual(summary, { members: 3, repos: 2, teams: 2, memberships: 3, grants: 3, skippedInherited: 1 });
});

test('unknown team permissions fall back to pull, and inherited access takes the strongest ancestor grant', async () => {
  const team = (id, slug, parent, repos) => ({
    databaseId: id, slug, name: slug, privacy: 'VISIBLE', parentTeam: parent && { slug: parent },
    members: page([]), repositories: page(repos.map(([p, n]) => ({ permission: p, node: { name: n } }))),
  });
  stub((name) => {
    if (name === 'members') return json(200, org({ membersWithRole: page([]) }));
    if (name === 'repos') return json(200, org({ repositories: page([{ name: 'r', visibility: 'PUBLIC' }], null, 'nodes') }));
    return json(200, org({ teams: page([
      team(1, 'top', null, [['ADMIN', 'r']]),
      team(2, 'mid', 'top', [['READ', 'r']]),
      team(3, 'leaf', 'mid', [['CUSTOM', 'r']]),
      // the nearer ancestor is the stronger one here
      team(4, 'top2', null, [['READ', 'r']]),
      team(5, 'mid2', 'top2', [['ADMIN', 'r']]),
      team(6, 'leaf2', 'mid2', [['WRITE', 'r']]),
    ], null, 'nodes') }));
  });
  const { model, summary } = await importFromGitHub('t', 'acme');
  assert.equal(model.repos[0].visibility, 'public');
  assert.deepEqual(model.teams.map((t) => t.repos.length), [1, 0, 0, 1, 1, 0]);
  assert.equal(summary.skippedInherited, 3);
});

test('API errors are reported', async () => {
  stub(() => json(200, { errors: [{ message: 'bad one' }, { message: 'bad two' }] }));
  await assert.rejects(importFromGitHub('t', 'acme'), /GitHub API: bad one; bad two/);

  stub(() => json(401, { message: 'Bad credentials' }));
  await assert.rejects(importFromGitHub('t', 'acme'), /GitHub API: Bad credentials/);

  stub(() => ({ ok: false, status: 502, statusText: 'Bad Gateway', json: async () => { throw new Error('not json'); } }));
  await assert.rejects(importFromGitHub('t', 'acme'), /GitHub API: Bad Gateway/);

  stub(() => json(200, { data: { organization: null } }));
  await assert.rejects(importFromGitHub('t', 'nope'), /Organization "nope" not found or not accessible/);
});
