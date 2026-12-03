// IDP GitHub Manager: local server (no dependencies).
//   node server.js   ->  http://127.0.0.1:4300

import http from 'node:http';
import { readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { normalizeModel, validateModel } from './lib/model.js';
import { generateTerraform, STATIC_FILES, GENERATED_PREFIX, DEFAULT_MODULE_SOURCE, parsePlanSummary } from './lib/terraform.js';
import { importFromGitHub } from './lib/github.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA_FILE = path.join(ROOT, 'data', 'org.json');
const SAMPLE_FILE = path.join(ROOT, 'data', 'sample.json');
const TF_DIR = process.env.TF_DIR ? path.resolve(process.env.TF_DIR) : path.join(ROOT, 'terraform');
const PLAN_FILE = path.join(TF_DIR, 'tfplan');
// Where Terraform loads the github_repository module from: a git URL, or a local path
// (relative paths are relative to TF_DIR, e.g. ../../dne-pe-terraform-modules/terraform/github/github_repository).
const MODULE_SOURCE = process.env.TF_MODULE_SOURCE || DEFAULT_MODULE_SOURCE;
const TF_OPTS = { moduleSource: MODULE_SOURCE };
const PUBLIC_DIR = path.join(ROOT, 'public');
const PORT = Number(process.env.PORT || 4300);
const HOST = process.env.HOST || '127.0.0.1';

const run = { proc: null, kind: null, lastPlan: null };

// ---------------------------------------------------------------- helpers

let cachedToken = null;
function getToken() {
  if (process.env.GITHUB_TOKEN) return { token: process.env.GITHUB_TOKEN, source: 'GITHUB_TOKEN' };
  if (cachedToken) return { token: cachedToken, source: 'gh auth' };
  try {
    const t = execFileSync('gh', ['auth', 'token'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    if (t) {
      cachedToken = t;
      return { token: t, source: 'gh auth' };
    }
  } catch {
    /* gh missing or not logged in */
  }
  return { token: null, source: null };
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

async function readSaved() {
  if (!existsSync(DATA_FILE)) return null;
  return readFile(DATA_FILE, 'utf8');
}

async function loadModel() {
  const saved = await readSaved();
  if (saved) return { model: normalizeModel(JSON.parse(saved)), source: 'saved' };
  return { model: normalizeModel(JSON.parse(await readFile(SAMPLE_FILE, 'utf8'))), source: 'sample' };
}

async function writeTerraform(model) {
  await mkdir(TF_DIR, { recursive: true });
  for (const [name, content] of Object.entries(STATIC_FILES)) {
    const p = path.join(TF_DIR, name);
    if (!existsSync(p)) await writeFile(p, content);
  }
  const files = generateTerraform(model, TF_OPTS);
  for (const f of await readdir(TF_DIR)) {
    if (f.startsWith(GENERATED_PREFIX) && f.endsWith('.tf') && !(f in files)) await unlink(path.join(TF_DIR, f));
  }
  for (const [name, content] of Object.entries(files)) await writeFile(path.join(TF_DIR, name), content);
  return Object.keys(files);
}

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

async function readBody(req) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > 20 * 1024 * 1024) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text ? JSON.parse(text) : {};
}

function terraformVersion() {
  try {
    return execFileSync('terraform', ['version'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).split('\n')[0];
  } catch {
    return null;
  }
}
const TF_VERSION = terraformVersion();

// ---------------------------------------------------------------- terraform runner

function streamTerraform(res, steps, { env, onDone }) {
  res.writeHead(200, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  });
  let output = '';
  let finished = false;
  let i = 0;
  const write = (s) => {
    output += s;
    res.write(s);
  };
  const finish = (code) => {
    if (finished) return;
    finished = true;
    run.proc = null;
    run.kind = null;
    try {
      onDone?.(code, output);
    } finally {
      res.end(`\n__EXIT__ ${code}\n`);
    }
  };
  const next = () => {
    if (i >= steps.length) return finish(0);
    const args = steps[i++];
    write(`\n$ terraform ${args.join(' ')}\n`);
    const p = spawn('terraform', args, { cwd: TF_DIR, env, windowsHide: true });
    run.proc = p;
    p.stdout.on('data', (d) => write(d.toString()));
    p.stderr.on('data', (d) => write(d.toString()));
    p.on('error', (e) => {
      write(`\nFailed to start terraform: ${e.message}\n`);
      finish(1);
    });
    p.on('close', (code) => (code === 0 ? next() : finish(code ?? 1)));
  };
  res.on('close', () => {
    if (!finished && run.proc) run.proc.kill();
  });
  next();
}

async function prepareRun(res, kind) {
  if (run.proc) return send(res, 409, { error: `Terraform ${run.kind} is already running.` });
  if (!TF_VERSION) return send(res, 500, { error: 'terraform was not found on PATH.' });
  const saved = await readSaved();
  if (!saved) return send(res, 400, { error: 'Save the model before running Terraform.' });
  const model = normalizeModel(JSON.parse(saved));
  if (!model.settings.owner) return send(res, 400, { error: 'Set the GitHub organization first.' });
  const { token } = getToken();
  if (!token) {
    return send(res, 400, { error: 'No GitHub token. Set GITHUB_TOKEN or run "gh auth login", then restart.' });
  }
  await writeTerraform(model);
  run.kind = kind;
  return {
    hash: sha(saved),
    env: {
      ...process.env,
      GITHUB_TOKEN: token,
      GITHUB_OWNER: model.settings.owner,
      TF_IN_AUTOMATION: '1',
      TF_INPUT: '0',
    },
  };
}

// Always init: it is quick when nothing changed, and it picks up a changed module source.
function initSteps() {
  return [['init', '-no-color', '-input=false']];
}

// ---------------------------------------------------------------- routes

const routes = {
  'GET /api/status': async (req, res) => {
    const saved = await readSaved();
    const owner = saved ? normalizeModel(JSON.parse(saved)).settings.owner : '';
    const { source } = getToken();
    const plan = run.lastPlan
      ? { ...run.lastPlan, valid: !!saved && run.lastPlan.hash === sha(saved) && existsSync(PLAN_FILE) }
      : null;
    send(res, 200, {
      owner,
      tokenSource: source,
      terraform: TF_VERSION,
      tfDir: TF_DIR,
      initialized: existsSync(path.join(TF_DIR, '.terraform')),
      modelSource: saved ? 'saved' : 'sample',
      running: run.kind,
      plan,
    });
  },

  'GET /api/model': async (req, res) => {
    const { model, source } = await loadModel();
    send(res, 200, { model, source });
  },

  'PUT /api/model': async (req, res) => {
    const body = await readBody(req);
    const model = normalizeModel(body.model);
    const errors = validateModel(model);
    if (errors.length) return send(res, 400, { error: 'The model has problems.', errors });
    await mkdir(path.dirname(DATA_FILE), { recursive: true });
    await writeFile(DATA_FILE, JSON.stringify(model, null, 2) + '\n');
    const files = await writeTerraform(model);
    send(res, 200, { model, files });
  },

  'POST /api/terraform/preview': async (req, res) => {
    const body = await readBody(req);
    const model = normalizeModel(body.model);
    const errors = validateModel(model);
    send(res, 200, { files: generateTerraform(model, TF_OPTS), errors, providers: STATIC_FILES['providers.tf'] });
  },

  'POST /api/import': async (req, res) => {
    const body = await readBody(req);
    const owner = String(body.owner || '').trim();
    if (!/^[A-Za-z0-9-]{1,39}$/.test(owner)) return send(res, 400, { error: 'Enter a valid organization name.' });
    const { token } = getToken();
    if (!token) return send(res, 400, { error: 'No GitHub token. Set GITHUB_TOKEN or run "gh auth login", then restart.' });
    const result = await importFromGitHub(token, owner);
    send(res, 200, { model: normalizeModel(result.model), summary: result.summary });
  },

  'POST /api/terraform/plan': async (req, res) => {
    const ctx = await prepareRun(res, 'plan');
    if (!ctx) return;
    run.lastPlan = null;
    streamTerraform(res, [...initSteps(), ['plan', '-no-color', '-input=false', '-out=tfplan']], {
      env: ctx.env,
      onDone: (code, output) => {
        if (code === 0) run.lastPlan = { hash: ctx.hash, at: new Date().toISOString(), summary: parsePlanSummary(output) };
      },
    });
  },

  'POST /api/terraform/apply': async (req, res) => {
    const saved = await readSaved();
    if (!run.lastPlan || !saved || run.lastPlan.hash !== sha(saved) || !existsSync(PLAN_FILE)) {
      return send(res, 409, { error: 'No current plan. Run Plan again after your latest save.' });
    }
    const ctx = await prepareRun(res, 'apply');
    if (!ctx) return;
    streamTerraform(res, [['apply', '-no-color', '-input=false', 'tfplan']], {
      env: ctx.env,
      onDone: () => {
        run.lastPlan = null;
        unlink(PLAN_FILE).catch(() => {});
      },
    });
  },

  'POST /api/terraform/cancel': async (req, res) => {
    if (run.proc) run.proc.kill();
    send(res, 200, { ok: true });
  },
};

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR + path.sep) || !existsSync(file)) {
    res.writeHead(404).end('Not found');
    return;
  }
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream', 'Cache-Control': 'no-cache' });
  res.end(await readFile(file));
}

const server = http.createServer(async (req, res) => {
  try {
    const { pathname } = new URL(req.url, 'http://localhost');
    if (pathname.startsWith('/api/')) {
      // Mutating calls must carry a custom header. Browsers cannot send it cross-origin without
      // a CORS preflight, which this server never approves, so other sites cannot drive it.
      if (req.method !== 'GET' && req.headers['x-grm'] !== '1') return send(res, 403, { error: 'Forbidden' });
      const handler = routes[`${req.method} ${pathname}`];
      if (!handler) return send(res, 404, { error: 'Not found' });
      return await handler(req, res);
    }
    if (req.method !== 'GET') return send(res, 405, { error: 'Method not allowed' });
    await serveStatic(req, res, pathname);
  } catch (e) {
    console.error(e);
    if (!res.headersSent) send(res, e.status || 500, { error: e.message });
    else res.end();
  }
});

server.listen(PORT, HOST, () => {
  const { source } = getToken();
  console.log(`IDP GitHub Manager running at http://${HOST}:${PORT}`);
  console.log(`  Terraform: ${TF_VERSION || 'NOT FOUND'}   folder: ${TF_DIR}`);
  console.log(`  Module: ${MODULE_SOURCE}`);
  console.log(`  GitHub token: ${source || 'none (set GITHUB_TOKEN or run "gh auth login")'}`);
});
