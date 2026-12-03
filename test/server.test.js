import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer, defaultOptions, firstLine, readBody, main, listenAddress } from '../server.js';
import { DEFAULT_MODULE_SOURCE } from '../lib/terraform.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_TF = path.join(ROOT, 'test', 'fixtures', 'fake-terraform.mjs');
const SAMPLE = path.join(ROOT, 'data', 'sample.json');
const H = { 'X-GRM': '1', 'Content-Type': 'application/json' };

let tmp;
before(() => { tmp = mkdtempSync(path.join(tmpdir(), 'grm-test-')); });
after(() => rmSync(tmp, { recursive: true, force: true }));

const quiet = (t) => t.mock.method(console, 'error', () => {});

/** Starts a server on a free port with temp folders; returns helpers. */
async function start(t, opts = {}) {
  const dir = mkdtempSync(path.join(tmp, 's-'));
  const env = { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, GITHUB_TOKEN: 'tok', ...opts.env };
  const server = createServer({
    dataFile: path.join(dir, 'data', 'org.json'),
    sampleFile: SAMPLE,
    tfDir: path.join(dir, 'tf'),
    moduleSource: '../mod',
    terraform: { cmd: process.execPath, args: [FAKE_TF] },
    terraformVersion: () => 'Terraform v9.9.9',
    ghToken: () => null,
    importFromGitHub: async () => { throw new Error('not stubbed'); },
    ...opts,
    env,
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = async (method, url, body, headers = H) => {
    const res = await fetch(base + url, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { /* text */ }
    return { status: res.status, type: res.headers.get('content-type'), text, json };
  };
  return { dir, base, call, server, tf: path.join(dir, 'tf'), data: path.join(dir, 'data', 'org.json') };
}

const sample = () => JSON.parse(readFileSync(SAMPLE, 'utf8'));
const owned = () => ({ ...sample(), settings: { owner: 'acme' } });

// ------------------------------------------------------------------ helpers

test('defaultOptions reads the environment', () => {
  const d = defaultOptions({});
  assert.equal(d.moduleSource, DEFAULT_MODULE_SOURCE);
  assert.equal(d.tfDir, path.join(ROOT, 'terraform'));
  assert.equal(d.dataFile, path.join(ROOT, 'data', 'org.json'));
  assert.deepEqual(d.terraform, { cmd: 'terraform', args: [] });
  const e = defaultOptions({ TF_DIR: 'x/tf', TF_MODULE_SOURCE: '../m', DATA_DIR: 'x/data' });
  assert.equal(e.tfDir, path.resolve('x/tf'));
  assert.equal(e.dataFile, path.resolve('x/data/org.json'));
  assert.equal(e.sampleFile, path.join(ROOT, 'data', 'sample.json'));
  assert.equal(e.moduleSource, '../m');
  // these run the real terraform and gh: a version line or token if installed, otherwise null
  for (const v of [e.terraformVersion(), e.ghToken()]) assert.ok(v === null || (typeof v === 'string' && v.length > 0));
});

test('firstLine returns the first line of output, or null', () => {
  assert.equal(firstLine(process.execPath, ['-e', 'console.log(" one \\ntwo")']), 'one');
  assert.equal(firstLine(process.execPath, ['-e', '']), null);
  assert.equal(firstLine('definitely-not-a-command-xyz', []), null);
});

test('readBody parses JSON and rejects bad or oversized bodies', async () => {
  const body = (...parts) => (async function* () { for (const p of parts) yield Buffer.from(p); })();
  assert.deepEqual(await readBody(body()), {});
  assert.deepEqual(await readBody(body('{"a":', '1}')), { a: 1 });
  await assert.rejects(readBody(body('{nope')), (e) => e.status === 400);
  await assert.rejects(readBody(body('12345', '678'), 6), (e) => e.status === 413);
});

test('main starts the server and logs where it is', async (t) => {
  const lines = [];
  const server = main({ PORT: '0', HOST: '127.0.0.1', GITHUB_TOKEN: 'x', TF_MODULE_SOURCE: '../m', PATH: process.env.PATH }, (l) => lines.push(l));
  await new Promise((r) => server.on('listening', r));
  t.after(() => new Promise((r) => { server.close(r); server.closeAllConnections(); }));
  assert.match(lines[0], /^IDP GitHub Manager running at http:\/\/127\.0\.0\.1:\d+$/);
  assert.match(lines[1], /Terraform: /);
  assert.equal(lines[2], '  Module: ../m');
  assert.equal(lines[3], '  GitHub token: GITHUB_TOKEN');
});

test('main reports a missing terraform and token', async (t) => {
  const lines = [];
  const server = main({ PORT: '0' }, (l) => lines.push(l), { terraformVersion: () => null, ghToken: () => null });
  await new Promise((r) => server.on('listening', r));
  t.after(() => new Promise((r) => server.close(r)));
  assert.match(lines[0], /http:\/\/127\.0\.0\.1:/);
  assert.match(lines[1], /Terraform: NOT FOUND/);
  assert.equal(lines[3], '  GitHub token: none (set GITHUB_TOKEN or run "gh auth login")');
});

test('listenAddress defaults to localhost:4300', () => {
  assert.deepEqual(listenAddress({}), { port: 4300, host: '127.0.0.1' });
  assert.deepEqual(listenAddress({ PORT: '8080', HOST: '0.0.0.0' }), { port: 8080, host: '0.0.0.0' });
});

// ------------------------------------------------------------------ static files and routing

test('serves the UI and refuses anything outside it', async (t) => {
  const pub = mkdtempSync(path.join(tmp, 'pub-'));
  writeFileSync(path.join(pub, 'index.html'), '<h1>hi</h1>');
  writeFileSync(path.join(pub, 'app.js'), 'x');
  writeFileSync(path.join(pub, 'notes.txt'), 'n');
  const { call } = await start(t, { publicDir: pub });
  let r = await call('GET', '/');
  assert.equal(r.status, 200);
  assert.equal(r.type, 'text/html; charset=utf-8');
  assert.equal(r.text, '<h1>hi</h1>');
  assert.equal((await call('GET', '/app.js')).type, 'text/javascript; charset=utf-8');
  assert.equal((await call('GET', '/notes.txt')).type, 'application/octet-stream');
  assert.equal((await call('GET', '/missing.js')).status, 404);
  assert.equal((await call('GET', '/..%2fpackage.json')).status, 404);
  assert.equal((await call('GET', '/%E0%A4%A')).status, 404);
  r = await call('POST', '/', '');
  assert.equal(r.status, 405);
});

test('the real UI files are served', async (t) => {
  const { call } = await start(t, { publicDir: path.join(ROOT, 'public') });
  for (const [f, type] of [['/', 'text/html'], ['/app.js', 'text/javascript'], ['/styles.css', 'text/css'], ['/logo.svg', 'image/svg+xml']]) {
    const r = await call('GET', f);
    assert.equal(r.status, 200, f);
    assert.ok(r.type.startsWith(type), f);
  }
});

test('API calls that change state need the custom header', async (t) => {
  const { call } = await start(t);
  const r = await call('PUT', '/api/model', { model: sample() }, { 'Content-Type': 'application/json' });
  assert.equal(r.status, 403);
  assert.equal((await call('GET', '/api/nope')).status, 404);
  assert.equal((await call('POST', '/api/nope', {})).status, 404);
});

test('unexpected errors become a 500 with the message', async (t) => {
  quiet(t);
  const { call } = await start(t, { importFromGitHub: async () => { throw new Error('boom'); } });
  const r = await call('POST', '/api/import', { owner: 'acme' });
  assert.equal(r.status, 500);
  assert.equal(r.json.error, 'boom');
  assert.equal((await call('PUT', '/api/model', '{bad')).status, 400);
});

// ------------------------------------------------------------------ model and preview

test('model is the sample until saved, then the saved file', async (t) => {
  const { call, tf, data } = await start(t);
  let r = await call('GET', '/api/model');
  assert.equal(r.json.source, 'sample');
  assert.equal(r.json.model.teams.length, sample().teams.length);
  r = await call('GET', '/api/status');
  assert.equal(r.json.modelSource, 'sample');
  assert.equal(r.json.owner, '');
  assert.equal(r.json.tokenSource, 'GITHUB_TOKEN');
  assert.equal(r.json.terraform, 'Terraform v9.9.9');
  assert.equal(r.json.initialized, false);
  assert.equal(r.json.plan, null);

  // invalid model is rejected and nothing is written
  r = await call('PUT', '/api/model', { model: { members: [{ login: '-bad' }] } });
  assert.equal(r.status, 400);
  assert.match(r.json.errors[0], /not a valid GitHub login/);
  assert.equal(existsSync(data), false);

  // a user-owned providers.tf is kept; stale generated files are removed; other files are left alone
  mkdirSync(tf, { recursive: true });
  writeFileSync(path.join(tf, 'providers.tf'), '# mine');
  writeFileSync(path.join(tf, 'generated_old.tf'), 'old');
  writeFileSync(path.join(tf, 'generated_notes.txt'), 'keep');
  writeFileSync(path.join(tf, 'extra.tf'), 'keep');
  r = await call('PUT', '/api/model', { model: owned() });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.files, ['generated_github_repository.tf', 'generated_members.tf', 'generated_imports.tf']);
  assert.deepEqual(readdirSync(tf).sort(), ['extra.tf', 'generated_github_repository.tf', 'generated_imports.tf', 'generated_members.tf', 'generated_notes.txt', 'providers.tf']);
  assert.equal(readFileSync(path.join(tf, 'providers.tf'), 'utf8'), '# mine');
  assert.match(readFileSync(path.join(tf, 'generated_github_repository.tf'), 'utf8'), /source = "\.\.\/mod"/);
  assert.equal(JSON.parse(readFileSync(data, 'utf8')).settings.owner, 'acme');

  r = await call('GET', '/api/model');
  assert.equal(r.json.source, 'saved');
  r = await call('GET', '/api/status');
  assert.equal(r.json.owner, 'acme');
  assert.equal(r.json.modelSource, 'saved');
});

test('the first save writes providers.tf', async (t) => {
  const { call, tf } = await start(t);
  await call('PUT', '/api/model', { model: owned() });
  assert.match(readFileSync(path.join(tf, 'providers.tf'), 'utf8'), /integrations\/github/);
});

test('preview returns generated files and problems without saving', async (t) => {
  const { call, data } = await start(t);
  const r = await call('POST', '/api/terraform/preview', { model: { members: [{ login: '-bad' }] } });
  assert.equal(r.status, 200);
  assert.ok(r.json.files['generated_github_repository.tf'].includes('module "github_repository"'));
  assert.equal(r.json.errors.length, 1);
  assert.match(r.json.providers, /required_providers/);
  assert.equal(existsSync(data), false);
  assert.equal((await call('POST', '/api/terraform/preview', '')).status, 200);
});

// ------------------------------------------------------------------ import

test('import checks the organization name and token, then returns a normalized model', async (t) => {
  const seen = [];
  const { call } = await start(t, {
    env: { GITHUB_TOKEN: '' },
    ghToken: () => { seen.push('gh'); return 'from-gh'; },
    importFromGitHub: async (token, org) => {
      seen.push([token, org]);
      return { model: { settings: { owner: org }, members: [{ login: 'ann' }] }, summary: { members: 1 } };
    },
  });
  assert.equal((await call('POST', '/api/import', { owner: 'bad org' })).status, 400);
  assert.equal((await call('POST', '/api/import', {})).status, 400);
  const r = await call('POST', '/api/import', { owner: ' acme ' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.json.summary, { members: 1 });
  assert.equal(r.json.model.members[0].orgRole, 'member');
  await call('POST', '/api/import', { owner: 'acme' });
  assert.deepEqual(seen, ['gh', ['from-gh', 'acme'], ['from-gh', 'acme']]); // gh token is read once
  assert.equal((await call('GET', '/api/status')).json.tokenSource, 'gh auth');
});

test('import without any token is refused', async (t) => {
  const { call } = await start(t, { env: { GITHUB_TOKEN: '' } });
  const r = await call('POST', '/api/import', { owner: 'acme' });
  assert.equal(r.status, 400);
  assert.match(r.json.error, /No GitHub token/);
  assert.equal((await call('GET', '/api/status')).json.tokenSource, null);
});

// ------------------------------------------------------------------ plan and apply

const exitCode = (text) => Number(text.match(/__EXIT__ (\S+)/)[1]);

test('plan and apply run terraform in order and track the plan', async (t) => {
  const { call, tf } = await start(t);
  assert.equal((await call('POST', '/api/terraform/apply', '')).status, 409);
  await call('PUT', '/api/model', { model: owned() });

  let r = await call('POST', '/api/terraform/plan', '');
  assert.equal(r.status, 200);
  assert.equal(r.type, 'text/plain; charset=utf-8');
  assert.equal(exitCode(r.text), 0);
  assert.ok(r.text.indexOf('$ terraform init -no-color -input=false') < r.text.indexOf('$ terraform plan -no-color -input=false -out=tfplan'));
  assert.match(r.text, /fake init owner=acme token=set/);

  r = await call('GET', '/api/status');
  assert.equal(r.json.plan.valid, true);
  assert.deepEqual(r.json.plan.summary, { import: 1, add: 2, change: 0, destroy: 0, noChanges: false });
  assert.equal(r.json.running, null);

  r = await call('POST', '/api/terraform/apply', '');
  assert.equal(exitCode(r.text), 0);
  assert.match(r.text, /\$ terraform apply -no-color -input=false tfplan[\s\S]*Apply complete!/);
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(existsSync(path.join(tf, 'tfplan')), false);
  assert.equal((await call('GET', '/api/status')).json.plan, null);
  assert.equal((await call('POST', '/api/terraform/apply', '')).status, 409);
});

test('saving after a plan makes it stale', async (t) => {
  const { call, tf } = await start(t);
  await call('PUT', '/api/model', { model: owned() });
  await call('POST', '/api/terraform/plan', '');
  const m = owned();
  m.teams[0].description = 'changed';
  await call('PUT', '/api/model', { model: m });
  assert.equal((await call('GET', '/api/status')).json.plan.valid, false);
  assert.equal((await call('POST', '/api/terraform/apply', '')).status, 409);
  // and a plan file that disappeared is not current either
  await call('POST', '/api/terraform/plan', '');
  rmSync(path.join(tf, 'tfplan'));
  assert.equal((await call('GET', '/api/status')).json.plan.valid, false);
});

test('a failing step stops the run and records no plan', async (t) => {
  const { call } = await start(t, { env: { FAKE_TF_FAIL: 'init' } });
  await call('PUT', '/api/model', { model: owned() });
  const r = await call('POST', '/api/terraform/plan', '');
  assert.equal(exitCode(r.text), 1);
  assert.match(r.text, /Error: init failed/);
  assert.doesNotMatch(r.text, /\$ terraform plan/);
  assert.equal((await call('GET', '/api/status')).json.plan, null);
});

test('plan is refused until terraform, a saved model, an organization and a token are there', async (t) => {
  let s = await start(t, { terraformVersion: () => null });
  let r = await s.call('POST', '/api/terraform/plan', '');
  assert.equal(r.status, 500);
  assert.match(r.json.error, /terraform was not found/);

  s = await start(t);
  r = await s.call('POST', '/api/terraform/plan', '');
  assert.equal(r.status, 400);
  assert.match(r.json.error, /Save the model/);
  await s.call('PUT', '/api/model', { model: sample() });
  r = await s.call('POST', '/api/terraform/plan', '');
  assert.match(r.json.error, /organization/);

  s = await start(t, { env: { GITHUB_TOKEN: '' } });
  await s.call('PUT', '/api/model', { model: owned() });
  r = await s.call('POST', '/api/terraform/plan', '');
  assert.match(r.json.error, /No GitHub token/);
});

test('a terraform that cannot start is reported', async (t) => {
  const { call } = await start(t, { terraform: { cmd: path.join(tmp, 'no-such-terraform'), args: [] } });
  await call('PUT', '/api/model', { model: owned() });
  const r = await call('POST', '/api/terraform/plan', '');
  assert.match(r.text, /Failed to start terraform/);
  assert.equal(exitCode(r.text), 1);
});

test('only one run at a time, and cancel stops it', async (t) => {
  const { call, base } = await start(t, { env: { FAKE_TF_HANG: 'plan' } });
  await call('PUT', '/api/model', { model: owned() });
  assert.deepEqual((await call('POST', '/api/terraform/cancel', '')).json, { ok: true }); // nothing running

  const running = fetch(`${base}/api/terraform/plan`, { method: 'POST', headers: H }).then((r) => r.text());
  for (let i = 0; i < 100 && (await call('GET', '/api/status')).json.running !== 'plan'; i++) await new Promise((r) => setTimeout(r, 20));

  const busy = await call('POST', '/api/terraform/plan', '');
  assert.equal(busy.status, 409);
  assert.match(busy.json.error, /plan is already running/);

  // wait until the hanging plan step has started, then cancel it
  await new Promise((r) => setTimeout(r, 300));
  await call('POST', '/api/terraform/cancel', '');
  const text = await running;
  assert.notEqual(exitCode(text), 0);
  assert.equal((await call('GET', '/api/status')).json.running, null);
});

test('closing the browser request stops terraform', async (t) => {
  const { call, base } = await start(t, { env: { FAKE_TF_HANG: 'init' } });
  await call('PUT', '/api/model', { model: owned() });
  const ac = new AbortController();
  const res = await fetch(`${base}/api/terraform/plan`, { method: 'POST', headers: H, signal: ac.signal });
  const reader = res.body.getReader();
  await reader.read(); // first chunk: the command line
  ac.abort();
  for (let i = 0; i < 100 && (await call('GET', '/api/status')).json.running; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal((await call('GET', '/api/status')).json.running, null);
});

test('apply is refused while another run is going, and a missing plan file at the end is fine', async (t) => {
  const { call, base, tf } = await start(t, { env: { FAKE_TF_HANG: 'apply' } });
  await call('PUT', '/api/model', { model: owned() });
  await call('POST', '/api/terraform/plan', '');
  const running = fetch(`${base}/api/terraform/apply`, { method: 'POST', headers: H }).then((r) => r.text());
  for (let i = 0; i < 100 && (await call('GET', '/api/status')).json.running !== 'apply'; i++) await new Promise((r) => setTimeout(r, 20));
  const busy = await call('POST', '/api/terraform/apply', '');
  assert.equal(busy.status, 409);
  assert.match(busy.json.error, /apply is already running/);
  await new Promise((r) => setTimeout(r, 300));
  rmSync(path.join(tf, 'tfplan'));
  await call('POST', '/api/terraform/cancel', '');
  assert.notEqual(exitCode(await running), 0);
  await new Promise((r) => setTimeout(r, 50));
  assert.equal((await call('GET', '/api/status')).json.plan, null);
});
