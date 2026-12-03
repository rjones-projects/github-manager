import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeModel, validateModel } from '../lib/model.js';
import { generateTerraform, ident, q, parsePlanSummary } from '../lib/terraform.js';

const sample = () => normalizeModel(JSON.parse(readFileSync(new URL('../data/sample.json', import.meta.url), 'utf8')));

test('sample model is valid', () => {
  assert.deepEqual(validateModel(sample()), []);
});

test('teams, members and repositories go through the github_repository module', () => {
  const tf = generateTerraform(sample(), { moduleSource: '../modules/github_repository' })['generated_github_repository.tf'];
  assert.match(tf, /module "github_repository" \{\s+source = "\.\.\/modules\/github_repository"/);
  // nested team refers to its parent; maintainers and members are split
  assert.match(tf, /name\s+= "SRE"[^}]*parent_team = "Platform"\s+maintainers = \["tnguyen"\]\s+members\s+= \["rbrown"\]/s);
  // team access is listed on the repository with the model's permission
  assert.match(tf, /name\s+= "infra-modules"[\s\S]*?teams\s+= \[[\s\S]*?name = "Platform"\s+role = "admin"/);
  assert.doesNotMatch(tf, /resource "github_team"/);
});

test('adopted repositories keep their settings and skip the ruleset unless it exists', () => {
  const m = sample();
  Object.assign(m.repos[0], { imported: true, settings: { defaultBranch: 'develop', hasWiki: false, topics: ['docs'], ruleset: false } });
  const tf = generateTerraform(m)['generated_github_repository.tf'];
  const block = tf.slice(tf.indexOf(`= "${m.repos[0].name}"`));
  assert.match(block, /default_branch\s+= "develop"/);
  assert.match(block, /has_wiki\s+= false/);
  assert.match(block, /topics\s+= \["docs"\]/);
  assert.match(block, /auto_init\s+= false/);
  assert.match(block, /ruleset\s+= \{\s+enabled = false\s+\}/);
});

test('archived repositories are left out of the module', () => {
  const m = sample();
  m.repos[0].archived = true;
  const tf = generateTerraform(m)['generated_github_repository.tf'];
  assert.ok(tf.includes(`#   ${m.repos[0].name}\n`));
  assert.ok(!tf.includes(`= "${m.repos[0].name}"`));
});

test('identifiers are stable and valid', () => {
  assert.equal(ident('team', 'platform'), 'team_platform');
  assert.match(ident('repo', 'My.Repo'), /^repo_my_repo_[0-9a-f]{6}$/);
  assert.equal(ident('repo', 'My.Repo'), ident('repo', 'My.Repo'));
  assert.notEqual(ident('repo', 'a.b'), ident('repo', 'a_b'));
});

test('strings are escaped for HCL', () => {
  assert.equal(q('a "b" ${x} %{y}'), '"a \\"b\\" $${x} %%{y}"');
});

test('imported resources get import blocks inside the module; new ones do not', () => {
  const m = sample();
  m.settings.owner = 'acme';
  const team = m.teams[0];
  const grant = team.repos[0];
  const repo = m.repos.find((r) => r.key === grant.repo);
  Object.assign(team, { imported: true, id: '42' });
  team.members[0].imported = true;
  grant.imported = true;
  Object.assign(repo, { imported: true, settings: { ruleset: true, rulesetId: '7' } });
  const tf = generateTerraform(m)['generated_imports.tf'];
  const has = (to, id) => assert.ok(tf.includes(`  to = module.github_repository.${to}\n  id = "${id}"\n`), `missing import ${to} = ${id}`);
  has(`github_team.this["${team.name}"]`, '42');
  has(`github_team_members.this["${team.name}"]`, '42');
  has(`github_team_repository.teams["${repo.name}-${team.name}"]`, `42:${repo.name}`);
  has(`github_repository.this["${repo.name}"]`, repo.name);
  has(`github_branch_default.default["${repo.name}"]`, repo.name);
  has(`github_repository_ruleset.default_branch["${repo.name}"]`, `${repo.name}:7`);
  assert.equal((tf.match(/^import \{/gm) || []).length, 6);
});

test('managed members get an organization membership resource', () => {
  const m = sample();
  m.members.find((x) => x.login === 'mlee').managed = true;
  const files = generateTerraform(m);
  assert.match(files['generated_members.tf'], /resource "github_membership" "user_mlee"/);
});

test('validator catches cycles, secret nesting and dangling references', () => {
  const m = sample();
  m.teams.find((t) => t.key === 'engineering').parent = 'sre';
  m.teams.find((t) => t.key === 'data').parent = 'engineering';
  m.teams[0].members.push({ login: 'ghost', role: 'member' });
  const errs = validateModel(m).join('\n');
  assert.match(errs, /parent cycle/);
  assert.match(errs, /secret but nested/);
  assert.match(errs, /unknown member "ghost"/);
});

test('plan summary parsing', () => {
  assert.deepEqual(parsePlanSummary('Plan: 3 to import, 2 to add, 1 to change, 0 to destroy.'), { import: 3, add: 2, change: 1, destroy: 0, noChanges: false });
  assert.deepEqual(parsePlanSummary('Plan: 2 to add, 0 to change, 1 to destroy.'), { import: 0, add: 2, change: 0, destroy: 1, noChanges: false });
  assert.equal(parsePlanSummary('No changes. Your infrastructure matches the configuration.').noChanges, true);
});

test("enterprise managed user logins are accepted", async () => {
  const { normalizeModel: n, validateModel: v } = await import("../lib/model.js");
  const m = n({ members: [{ login: "jane-doe_voda" }] });
  assert.deepEqual(v(m), []);
});

test('hcl writes every kind of value', async () => {
  const { hcl } = await import('../lib/terraform.js');
  assert.equal(hcl(null), 'null');
  assert.equal(hcl(undefined), 'null');
  assert.equal(hcl({}), '{}');
  assert.equal(hcl({ a: undefined }), '{}');
  assert.equal(hcl([]), '[]');
  assert.equal(hcl([1, true, 'x']), '[1, true, "x"]');
  assert.equal(hcl({ 'a b': 1, ok: [null] }), '{\n  "a b" = 1\n  ok    = [null]\n}');
  const long = Array.from({ length: 20 }, (_, i) => `item-${i}`);
  assert.equal(hcl(long), `[\n${long.map((x) => `  "${x}"`).join(',\n')},\n]`);
  assert.equal(hcl([{ a: 1 }]), '[\n  {\n    a = 1\n  },\n]');
  assert.equal(q(null), '""');
  assert.equal(q(undefined), '""');
});

test('repositories without grants, teams without parents, and members without an owner', () => {
  const m = sample();
  m.repos.push({ key: 'lonely', name: 'lonely', description: '', visibility: 'private', imported: false, archived: false, settings: null });
  const member = m.members[0];
  Object.assign(member, { managed: true, imported: true });
  let files = generateTerraform(m);
  assert.match(files['generated_github_repository.tf'], /name\s+= "lonely"[^}]*teams\s+= \[\]/s);
  assert.doesNotMatch(files['generated_github_repository.tf'], /source = "\.\.\//);
  assert.ok(!files['generated_imports.tf'].includes('github_membership')); // no owner, so no import id
  m.settings.owner = 'acme';
  files = generateTerraform(m);
  assert.ok(files['generated_imports.tf'].includes(`id = "acme:${member.login}"`));
  assert.match(files['generated_github_repository.tf'], /github_org = "acme"/);
});

test('teams nest under their parent by ID, then slug, then name', () => {
  const m = sample();
  const child = m.teams.find((t) => t.parent);
  const parent = m.teams.find((t) => t.key === child.parent);
  const parentRef = () => generateTerraform(m)['generated_github_repository.tf'].match(new RegExp(`name\\s+= "${child.name}"[^}]*parent_team = "([^"]+)"`, 's'))[1];
  assert.equal(parentRef(), parent.name);
  parent.slug = 'the-slug';
  assert.equal(parentRef(), 'the-slug');
  parent.id = '99';
  assert.equal(parentRef(), '99');
});

test('plan summary parsing returns null for other output', () => {
  assert.equal(parsePlanSummary('Error: something went wrong'), null);
});
