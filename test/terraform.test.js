import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { normalizeModel, validateModel } from '../lib/model.js';
import { generateTerraform, ident, q, parsePlanSummary } from '../lib/terraform.js';

const sample = () => normalizeModel(JSON.parse(readFileSync(new URL('../data/sample.json', import.meta.url), 'utf8')));

test('sample model is valid', () => {
  assert.deepEqual(validateModel(sample()), []);
});

test('nested teams reference their parent resource', () => {
  const tf = generateTerraform(sample())['generated_teams.tf'];
  assert.match(tf, /resource "github_team" "team_sre" \{[^}]*parent_team_id\s+= github_team\.team_platform\.id/s);
  assert.match(tf, /resource "github_team_membership" "team_sre__user_rbrown"/);
  assert.match(tf, /resource "github_team_repository" "team_platform__repo_infra-modules"[^}]*permission\s+= "admin"/s);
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

test('imported resources get import blocks; new ones do not', () => {
  const m = sample();
  m.settings.owner = 'acme';
  Object.assign(m.teams[0], { imported: true, id: '42' });
  m.teams[0].members[0].imported = true;
  m.teams[0].repos[0].imported = true;
  Object.assign(m.repos[0], { imported: true, managed: true });
  const tf = generateTerraform(m)['generated_imports.tf'];
  assert.match(tf, /to = github_team\.team_engineering\s+id = "42"/);
  assert.match(tf, /to = github_team_membership\.team_engineering__user_jdoe\s+id = "42:jdoe"/);
  assert.match(tf, /to = github_team_repository\.team_engineering__repo_handbook\s+id = "42:handbook"/);
  assert.match(tf, /to = github_repository\.repo_handbook\s+id = "handbook"/);
  assert.doesNotMatch(tf, /team_platform/);
});

test('managed members and repos are referenced by resource', () => {
  const m = sample();
  m.members.find((x) => x.login === 'mlee').managed = true;
  m.repos.find((x) => x.key === 'api-gateway').managed = true;
  const files = generateTerraform(m);
  assert.match(files['generated_members.tf'], /resource "github_membership" "user_mlee"/);
  assert.match(files['generated_teams.tf'], /username = github_membership\.user_mlee\.username/);
  assert.match(files['generated_teams.tf'], /repository = github_repository\.repo_api-gateway\.name/);
  assert.match(files['generated_repositories.tf'], /archive_on_destroy = true/);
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
