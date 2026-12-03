import { test } from 'node:test';
import assert from 'node:assert/strict';
import { normalizeModel, validateModel } from '../lib/model.js';

const base = () => normalizeModel({
  settings: { owner: 'acme' },
  members: [{ login: 'ann' }, { login: 'bob' }],
  repos: [{ name: 'app' }],
  teams: [{ key: 'core', name: 'Core', members: [{ login: 'ann' }], repos: [{ repo: 'app' }] }],
});

test('normalizeModel fills defaults', () => {
  const m = normalizeModel();
  assert.deepEqual(m, { version: 1, settings: { owner: '' }, members: [], repos: [], teams: [] });
  const n = base();
  assert.deepEqual(n.members[0], { login: 'ann', name: '', avatar: '', orgRole: 'member', managed: false, imported: false });
  assert.deepEqual(n.repos[0], {
    key: 'app', name: 'app', description: '', visibility: 'private', managed: false, imported: false, archived: false, settings: null,
  });
  assert.deepEqual(n.teams[0], {
    key: 'core', id: null, slug: '', name: 'Core', description: '', privacy: 'closed', parent: null, imported: false,
    members: [{ login: 'ann', role: 'member', imported: false }],
    repos: [{ repo: 'app', permission: 'pull', imported: false }],
  });
});

test('normalizeModel keeps given values and trims names', () => {
  const m = normalizeModel({
    settings: { owner: ' acme ' },
    members: [{ login: ' ann ', name: 'Ann', avatar: 'a.png', orgRole: 'admin', managed: 1, imported: 1 }],
    repos: [{ key: 'k', name: ' app ', description: 'd', visibility: 'internal', managed: 1, imported: 1, archived: 1 }],
    teams: [{ key: ' t ', id: 7, slug: 's', name: ' T ', description: 'x', privacy: 'secret', parent: 'p', imported: 1,
      members: [{ login: 'ann', role: 'maintainer', imported: 1 }], repos: [{ repo: 'k', permission: 'admin', imported: 1 }] }],
  });
  assert.equal(m.settings.owner, 'acme');
  assert.deepEqual(m.members[0], { login: 'ann', name: 'Ann', avatar: 'a.png', orgRole: 'admin', managed: true, imported: true });
  assert.equal(m.repos[0].key, 'k');
  assert.equal(m.repos[0].name, 'app');
  assert.equal(m.repos[0].archived, true);
  assert.equal(m.teams[0].id, '7');
  assert.equal(m.teams[0].key, 't');
  assert.equal(m.teams[0].name, 'T');
  assert.equal(m.teams[0].parent, 'p');
  const bare = normalizeModel({ teams: [{ key: 'x' }] }).teams[0];
  assert.deepEqual([bare.members, bare.repos], [[], []]);
});

test('repository settings are normalized', () => {
  const s = (settings) => normalizeModel({ repos: [{ name: 'a', settings }] }).repos[0].settings;
  assert.equal(s(null), null);
  assert.equal(s('yes'), null);
  assert.deepEqual(s({}), { rulesetId: null });
  assert.deepEqual(
    s({ defaultBranch: ' dev ', hasWiki: 0, hasIssues: 1, topics: [' Docs ', '', null, 'x'], ruleset: 1, rulesetId: 42 }),
    { defaultBranch: 'dev', hasWiki: false, hasIssues: true, topics: ['docs', 'x'], ruleset: true, rulesetId: '42' },
  );
  assert.deepEqual(s({ topics: 'nope', ruleset: false }), { ruleset: false, rulesetId: null });
});

test('a valid model has no errors', () => {
  assert.deepEqual(validateModel(base()), []);
  const m = base();
  m.settings.owner = '';
  assert.deepEqual(validateModel(m), []);
});

test('validator reports organization, member and repository problems', () => {
  const m = normalizeModel({
    settings: { owner: 'bad org' },
    members: [{ login: '-x' }, { login: 'Ann' }, { login: 'ann', orgRole: 'owner' }],
    repos: [
      { key: 'bad key', name: 'bad name' },
      { key: 'a', name: 'App', visibility: 'secret' },
      { key: 'a', name: 'app' },
      { key: 'old', name: 'old', imported: true },
      { key: 'gone', name: 'gone', imported: true, archived: true },
      { key: 'br', name: 'br', settings: { defaultBranch: 'bad branch', topics: ['Ok', 'not ok', '-x'] } },
    ],
  });
  const errs = validateModel(m);
  const expect = [
    'Organization "bad org" is not a valid GitHub login.',
    'Member login "-x" is not a valid GitHub login.',
    'Member "ann" is listed twice.',
    'Member "ann" has invalid org role "owner".',
    'Repository key "bad key" is invalid.',
    'Repository name "bad name" is invalid (letters, digits, . _ - only).',
    'Repository "App" has invalid visibility "secret".',
    'Repository key "a" is used twice.',
    'Repository "app" is listed twice.',
    'Repository "old" has no settings from GitHub yet. Click "Import from GitHub" to read them before saving.',
    'Repository "br" has an invalid default branch "bad branch".',
    'Repository "br" has an invalid topic "not ok".',
    'Repository "br" has an invalid topic "-x".',
  ];
  assert.deepEqual(errs, expect);
});

test('validator reports team problems', () => {
  const m = base();
  m.teams.push(
    { key: 'bad key', name: '', privacy: 'open', parent: null, members: [], repos: [] },
    { key: 'core', name: 'CORE', privacy: 'closed', parent: 'nope', members: [], repos: [] },
    { key: 'sec', name: 'Sec', privacy: 'secret', parent: null, members: [], repos: [] },
    { key: 'kid', name: 'Kid', privacy: 'closed', parent: 'sec', imported: false,
      members: [{ login: 'ghost', role: 'member' }, { login: 'BOB', role: 'member' }, { login: 'bob', role: 'owner' }],
      repos: [{ repo: 'nope', permission: 'pull' }, { repo: 'app', permission: 'pull' }, { repo: 'app', permission: 'write' }] },
  );
  const errs = validateModel(m);
  for (const e of [
    'Team key "bad key" is invalid.',
    'Team "bad key" has no name.',
    'Team "" has invalid privacy "open".',
    'Team key "core" is used twice.',
    'Team name "CORE" is used twice.',
    'Team "CORE" has unknown parent "nope".',
    'Team "Sec" is secret but nested. GitHub only allows nesting of closed (visible) teams.',
    'Team "Kid" references unknown member "ghost".',
    'Member "bob" is in team "Kid" twice.',
    'Member "bob" in "Kid" has invalid role "owner".',
    'Team "Kid" references unknown repository "nope".',
    'Repository "app" is granted to "Kid" twice.',
    'Team "Kid" has invalid permission "write" on "app".',
  ]) assert.ok(errs.includes(e), `missing: ${e}\n${errs.join('\n')}`);
});

test('validator finds parent cycles', () => {
  const m = base();
  m.teams.push(
    { key: 'a', name: 'A', privacy: 'closed', parent: 'b', members: [], repos: [] },
    { key: 'b', name: 'B', privacy: 'closed', parent: 'a', members: [], repos: [] },
    { key: 'c', name: 'C', privacy: 'closed', parent: 'a', members: [], repos: [] },
  );
  const errs = validateModel(m);
  assert.ok(errs.includes('Team "A" is part of a parent cycle.'));
  assert.ok(errs.includes('Team "B" is part of a parent cycle.'));
  assert.ok(errs.includes('Team "C" is part of a parent cycle.'));
});
