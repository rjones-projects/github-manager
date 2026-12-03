// IDP GitHub Manager: local server (no dependencies).
//   node server.js   ->  http://127.0.0.1:4300

import http from 'node:http';
import { readFile, writeFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn, execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { normalizeModel, validateModel } from './lib/model.js';
import { generateTerraform, STATIC_FILES, GENERATED_PREFIX, DEFAULT_MODULE_SOURCE, parsePlanSummary } from './lib/terraform.js';
import { importFromGitHub } from './lib/github.js';

const ROOT = path.dirname(fileURLToPath(import.meta.url));

/** Runs a command and returns its trimmed first line of output, or null if it fails. */
export function firstLine(cmd, args) {
  try {
    return execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }).split('\n')[0].trim() || null;
  } catch {
    return null; // command missing or failed
  }
}

/** Default options, from the environment. */
export function defaultOptions(env = process.env) {
  return {
    dataFile: path.join(env.DATA_DIR ? path.resolve(env.DATA_DIR) : path.join(ROOT, 'data'), 'org.json'),
    sampleFile: path.join(ROOT, 'data', 'sample.json'),
    publicDir: path.join(ROOT, 'public'),
    tfDir: env.TF_DIR ? path.resolve(env.TF_DIR) : path.join(ROOT, 'terraform'),
    // Where Terraform loads the github_repository module from: a git URL, or a local path
    // (relative paths are relative to the Terraform folder).
    moduleSource: env.TF_MODULE_SOURCE || DEFAULT_MODULE_SOURCE,
    // How to start Terraform: the command, and arguments put before each Terraform subcommand.
    terraform: { cmd: 'terraform', args: [] },
    terraformVersion: () => firstLine('terraform', ['version']),
    ghToken: () => firstLine('gh', ['auth', 'token']),
    importFromGitHub,
    env,
  };
}

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}

export async function readBody(req, limit = 20 * 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const c of req) {
    size += c.length;
    if (size > limit) throw Object.assign(new Error('Request too large'), { status: 413 });
    chunks.push(c);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw Object.assign(new Error('Request body is not valid JSON'), { status: 400 });
  }
}

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

/** Creates the HTTP server. Options default to defaultOptions(); tests override them. */
export function createServer(overrides = {}) {
  const o = { ...defaultOptions(overrides.env), ...overrides };
  const { dataFile, sampleFile, publicDir, tfDir, env } = o;
  const planFile = path.join(tfDir, 'tfplan');
  const tfOpts = { moduleSource: o.moduleSource };
  const tfVersion = o.terraformVersion();
  const run = { proc: null, kind: null, lastPlan: null };

  let cachedToken = null;
  function getToken() {
    if (env.GITHUB_TOKEN) return { token: env.GITHUB_TOKEN, source: 'GITHUB_TOKEN' };
    if (!cachedToken) cachedToken = o.ghToken();
    return cachedToken ? { token: cachedToken, source: 'gh auth' } : { token: null, source: null };
  }

  const readSaved = async () => (existsSync(dataFile) ? readFile(dataFile, 'utf8') : null);

  async function loadModel() {
    const saved = await readSaved();
    if (saved) return { model: normalizeModel(JSON.parse(saved)), source: 'saved' };
    return { model: normalizeModel(JSON.parse(await readFile(sampleFile, 'utf8'))), source: 'sample' };
  }

  async function writeTerraform(model) {
    await mkdir(tfDir, { recursive: true });
    for (const [name, content] of Object.entries(STATIC_FILES)) {
      const p = path.join(tfDir, name);
      if (!existsSync(p)) await writeFile(p, content);
    }
    const files = generateTerraform(model, tfOpts);
    for (const f of await readdir(tfDir)) {
      if (f.startsWith(GENERATED_PREFIX) && f.endsWith('.tf') && !(f in files)) await unlink(path.join(tfDir, f));
    }
    for (const [name, content] of Object.entries(files)) await writeFile(path.join(tfDir, name), content);
    return Object.keys(files);
  }

  // ------------------------------------------------------------ terraform runner

  function streamTerraform(res, steps, { env: runEnv, onDone }) {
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
        onDone(code, output);
      } finally {
        res.end(`\n__EXIT__ ${code}\n`);
      }
    };
    const next = () => {
      if (i >= steps.length) return finish(0);
      const args = steps[i++];
      write(`\n$ terraform ${args.join(' ')}\n`);
      const p = spawn(o.terraform.cmd, [...o.terraform.args, ...args], { cwd: tfDir, env: runEnv, windowsHide: true });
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
    if (!tfVersion) return send(res, 500, { error: 'terraform was not found on PATH.' });
    const saved = await readSaved();
    if (!saved) return send(res, 400, { error: 'Save the model before running Terraform.' });
    const model = normalizeModel(JSON.parse(saved));
    if (!model.settings.owner) return send(res, 400, { error: 'Set the GitHub organization first.' });
    const { token } = getToken();
    if (!token) return send(res, 400, { error: 'No GitHub token. Set GITHUB_TOKEN or run "gh auth login", then restart.' });
    await writeTerraform(model);
    run.kind = kind;
    return {
      hash: sha(saved),
      env: { ...env, GITHUB_TOKEN: token, GITHUB_OWNER: model.settings.owner, TF_IN_AUTOMATION: '1', TF_INPUT: '0' },
    };
  }

  const planIsCurrent = (saved) => !!run.lastPlan && !!saved && run.lastPlan.hash === sha(saved) && existsSync(planFile);

  // ------------------------------------------------------------ routes

  const routes = {
    'GET /api/status': async (req, res) => {
      const saved = await readSaved();
      send(res, 200, {
        owner: saved ? normalizeModel(JSON.parse(saved)).settings.owner : '',
        tokenSource: getToken().source,
        terraform: tfVersion,
        tfDir,
        initialized: existsSync(path.join(tfDir, '.terraform')),
        modelSource: saved ? 'saved' : 'sample',
        running: run.kind,
        plan: run.lastPlan ? { ...run.lastPlan, valid: planIsCurrent(saved) } : null,
      });
    },

    'GET /api/model': async (req, res) => {
      send(res, 200, await loadModel());
    },

    'PUT /api/model': async (req, res) => {
      const body = await readBody(req);
      const model = normalizeModel(body.model);
      const errors = validateModel(model);
      if (errors.length) return send(res, 400, { error: 'The model has problems.', errors });
      await mkdir(path.dirname(dataFile), { recursive: true });
      await writeFile(dataFile, JSON.stringify(model, null, 2) + '\n');
      const files = await writeTerraform(model);
      send(res, 200, { model, files });
    },

    'POST /api/terraform/preview': async (req, res) => {
      const body = await readBody(req);
      const model = normalizeModel(body.model);
      send(res, 200, { files: generateTerraform(model, tfOpts), errors: validateModel(model), providers: STATIC_FILES['providers.tf'] });
    },

    'POST /api/import': async (req, res) => {
      const body = await readBody(req);
      const owner = String(body.owner || '').trim();
      if (!/^[A-Za-z0-9-]{1,39}$/.test(owner)) return send(res, 400, { error: 'Enter a valid organization name.' });
      const { token } = getToken();
      if (!token) return send(res, 400, { error: 'No GitHub token. Set GITHUB_TOKEN or run "gh auth login", then restart.' });
      const result = await o.importFromGitHub(token, owner);
      send(res, 200, { model: normalizeModel(result.model), summary: result.summary });
    },

    'POST /api/terraform/plan': async (req, res) => {
      const ctx = await prepareRun(res, 'plan');
      if (!ctx) return;
      run.lastPlan = null;
      // Always init: it is quick when nothing changed, and it picks up a changed module source.
      streamTerraform(res, [['init', '-no-color', '-input=false'], ['plan', '-no-color', '-input=false', '-out=tfplan']], {
        env: ctx.env,
        onDone: (code, output) => {
          if (code === 0) run.lastPlan = { hash: ctx.hash, at: new Date().toISOString(), summary: parsePlanSummary(output) };
        },
      });
    },

    'POST /api/terraform/apply': async (req, res) => {
      if (!planIsCurrent(await readSaved())) return send(res, 409, { error: 'No current plan. Run Plan again after your latest save.' });
      const ctx = await prepareRun(res, 'apply');
      if (!ctx) return;
      streamTerraform(res, [['apply', '-no-color', '-input=false', 'tfplan']], {
        env: ctx.env,
        onDone: () => {
          run.lastPlan = null;
          return unlink(planFile).catch(() => {});
        },
      });
    },

    'POST /api/terraform/cancel': async (req, res) => {
      if (run.proc) run.proc.kill();
      send(res, 200, { ok: true });
    },
  };

  async function serveStatic(res, pathname) {
    let file = null;
    try {
      file = path.resolve(publicDir, pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, ''));
    } catch {
      /* malformed escape sequence */
    }
    if (!file?.startsWith(publicDir + path.sep) || !existsSync(file)) return res.writeHead(404).end('Not found');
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
      await serveStatic(res, pathname);
    } catch (e) {
      if (!e.status) console.error(e);
      // Defensive: no handler throws after it starts a response.
      /* node:coverage disable */
      if (res.headersSent) return res.end();
      /* node:coverage enable */
      send(res, e.status || 500, { error: e.message });
    }
  });
  server.info = { tfDir, moduleSource: o.moduleSource, tfVersion, tokenSource: () => getToken().source };
  return server;
}

/** Where the server listens: PORT and HOST, defaulting to localhost:4300. */
export function listenAddress(env) {
  return { port: Number(env.PORT || 4300), host: env.HOST || '127.0.0.1' };
}

/** Starts the server when this file is run directly. */
export function main(env = process.env, log = console.log, overrides = {}) {
  const { port, host } = listenAddress(env);
  const server = createServer({ env, ...overrides });
  return server.listen(port, host, () => {
    const { tfDir, moduleSource, tfVersion, tokenSource } = server.info;
    log(`IDP GitHub Manager running at http://${host}:${server.address().port}`);
    log(`  Terraform: ${tfVersion || 'NOT FOUND'}   folder: ${tfDir}`);
    log(`  Module: ${moduleSource}`);
    log(`  GitHub token: ${tokenSource() || 'none (set GITHUB_TOKEN or run "gh auth login")'}`);
  });
}

// Only runs as `node server.js`, never when tests import this file.
/* node:coverage disable */
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
/* node:coverage enable */
