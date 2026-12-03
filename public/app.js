// IDP GitHub Manager: client (vanilla JS, no build step).

const PERMS = ['pull', 'triage', 'push', 'maintain', 'admin'];
const PERM_LABEL = { pull: 'Read', triage: 'Triage', push: 'Write', maintain: 'Maintain', admin: 'Admin' };
const rank = (p) => PERMS.indexOf(p);

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const clone = (o) => JSON.parse(JSON.stringify(o));
const lc = (s) => String(s).toLowerCase();
// Event targets can be the document or (in Firefox, during drags) a text node.
const elOf = (t) => (t?.nodeType === 1 ? t : t?.parentElement ?? null);

const S = {
  model: null,
  baseline: null,
  status: {},
  ix: null,
  rel: null,
  sel: null, // { type: 'member'|'team'|'repo', key }
  picked: { member: new Set(), repo: new Set() },
  collapsed: new Set(),
  reposOpen: new Set(), // Tree view cards showing every repository grant
  filters: { member: '', repo: '', team: '' },
  groupHi: {
    member: localStorage.getItem('grm.groupMembers') !== '0',
    repo: localStorage.getItem('grm.groupRepos') !== '0',
    team: localStorage.getItem('grm.groupTeams') !== '0', // scroll/zoom to highlighted teams
  },
  onlyInactive: {
    member: localStorage.getItem('grm.inactiveMembers') === '1',
    repo: localStorage.getItem('grm.inactiveRepos') === '1',
  },
  showInherited: true,
  compact: false,
  teamView: localStorage.getItem('grm.teamView') === 'chart' ? 'chart' : 'tree',
  zoom: Number(localStorage.getItem('grm.zoom')) || 1,
  defaultPerm: localStorage.getItem('grm.defaultPerm') || 'push',
  drawerTab: 'inspector',
  drawerOpen: localStorage.getItem('grm.drawer') !== 'closed',
  undo: [],
  redo: [],
  drag: null,
  tfOutput: '',
  running: null,
  code: null,
  codeFile: 'generated_github_repository.tf',
};

// ================================================================ API

async function api(path, { method = 'GET', body } = {}) {
  const res = await fetch(path, {
    method,
    headers: { 'Content-Type': 'application/json', 'X-GRM': '1' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { error: text };
  }
  if (!res.ok) throw Object.assign(new Error(json.error || res.statusText), { details: json });
  return json;
}

async function refreshStatus() {
  try {
    S.status = await api('/api/status');
  } catch {
    S.status = {};
  }
  renderHeader();
  if (S.drawerTab === 'terraform') renderDrawer();
}

// ================================================================ model helpers

function buildIndex() {
  const m = S.model;
  const ix = { team: new Map(), repo: new Map(), member: new Map(), children: new Map() };
  for (const t of m.teams) ix.team.set(t.key, t);
  for (const r of m.repos) ix.repo.set(r.key, r);
  for (const x of m.members) ix.member.set(lc(x.login), x);
  for (const t of m.teams) {
    const p = t.parent && ix.team.has(t.parent) ? t.parent : null;
    if (!ix.children.has(p)) ix.children.set(p, []);
    ix.children.get(p).push(t.key);
  }
  for (const list of ix.children.values()) list.sort((a, b) => ix.team.get(a).name.localeCompare(ix.team.get(b).name));
  S.ix = ix;
}

const teamOf = (k) => S.ix.team.get(k);
const repoOf = (k) => S.ix.repo.get(k);
const memberOf = (login) => S.ix.member.get(lc(login));

function ancestors(key) {
  const out = [];
  const seen = new Set([key]);
  let t = teamOf(key);
  while (t && t.parent && !seen.has(t.parent) && teamOf(t.parent)) {
    seen.add(t.parent);
    out.push(t.parent);
    t = teamOf(t.parent);
  }
  return out;
}
function descendants(key) {
  const out = [];
  const stack = [...(S.ix.children.get(key) || [])];
  while (stack.length) {
    const k = stack.pop();
    out.push(k);
    stack.push(...(S.ix.children.get(k) || []));
  }
  return out;
}
const teamPath = (key) => [...ancestors(key).reverse(), key].map((k) => teamOf(k)?.name).join(' / ');

/** Teams a member belongs to directly, plus the ancestor teams whose access they inherit. */
function memberAccess(login) {
  const l = lc(login);
  const teams = new Map();
  for (const t of S.model.teams) {
    const m = t.members.find((x) => lc(x.login) === l);
    if (m) teams.set(t.key, { kind: 'direct', role: m.role });
  }
  for (const [k, v] of [...teams]) {
    if (v.kind !== 'direct') continue;
    for (const a of ancestors(k)) if (!teams.has(a)) teams.set(a, { kind: 'inherited', via: k });
  }
  const repos = new Map();
  for (const [k] of teams) {
    for (const g of teamOf(k).repos) {
      const cur = repos.get(g.repo);
      if (!cur || rank(g.permission) > rank(cur.perm)) repos.set(g.repo, { perm: g.permission, via: k });
    }
  }
  return { teams, repos };
}

/** Teams with access to a repo (direct grants and child teams inheriting them) and the members that results in. */
function repoAccess(key) {
  const teams = new Map();
  for (const t of S.model.teams) {
    const g = t.repos.find((x) => x.repo === key);
    if (g) teams.set(t.key, { kind: 'direct', perm: g.permission });
  }
  for (const [k, v] of [...teams]) {
    if (v.kind !== 'direct') continue;
    for (const d of descendants(k)) {
      const cur = teams.get(d);
      if (!cur || (cur.kind === 'inherited' && rank(v.perm) > rank(cur.perm))) teams.set(d, { kind: 'inherited', perm: v.perm, via: k });
      else if (cur.kind === 'direct' && rank(v.perm) > rank(cur.perm)) cur.effective = v.perm;
    }
  }
  const members = new Map();
  for (const [k, v] of teams) {
    const perm = v.effective && rank(v.effective) > rank(v.perm) ? v.effective : v.perm;
    for (const m of teamOf(k).members) {
      const cur = members.get(lc(m.login));
      if (!cur || rank(perm) > rank(cur.perm)) members.set(lc(m.login), { perm, via: k });
    }
  }
  return { teams, members };
}

/** Members whose access flows through a team (direct + members of child teams) and repos it can reach. */
function teamAccess(key) {
  const t = teamOf(key);
  const members = new Map();
  for (const m of t.members) members.set(lc(m.login), { kind: 'direct', role: m.role });
  for (const d of descendants(key)) {
    for (const m of teamOf(d).members) if (!members.has(lc(m.login))) members.set(lc(m.login), { kind: 'inherited', via: d });
  }
  const repos = new Map();
  for (const g of t.repos) repos.set(g.repo, { kind: 'direct', perm: g.permission });
  for (const a of ancestors(key)) {
    for (const g of teamOf(a).repos) {
      const cur = repos.get(g.repo);
      if (!cur) repos.set(g.repo, { kind: 'inherited', perm: g.permission, via: a });
      else if (cur.kind === 'inherited' && rank(g.permission) > rank(cur.perm)) Object.assign(cur, { perm: g.permission, via: a });
    }
  }
  return { members, repos };
}

/** Repos a team inherits from ancestors that it doesn't already have at the same or higher level. */
function inheritedRepos(key) {
  const own = new Map(teamOf(key).repos.map((g) => [g.repo, g.permission]));
  const out = new Map();
  for (const a of ancestors(key)) {
    for (const g of teamOf(a).repos) {
      if (own.has(g.repo) && rank(own.get(g.repo)) >= rank(g.permission)) continue;
      const cur = out.get(g.repo);
      if (!cur || rank(g.permission) > rank(cur.perm)) out.set(g.repo, { perm: g.permission, via: a });
    }
  }
  return out;
}

function computeRel() {
  const sel = S.sel;
  if (!sel) return null;
  const rel = { members: new Map(), repos: new Map(), teams: new Map() };
  if (sel.type === 'member') {
    const a = memberAccess(sel.key);
    for (const [k, v] of a.teams) rel.teams.set(k, v.kind);
    for (const [k, v] of a.repos) rel.repos.set(k, { kind: 'direct', perm: v.perm });
  } else if (sel.type === 'repo') {
    const a = repoAccess(sel.key);
    for (const [k, v] of a.teams) rel.teams.set(k, v.kind);
    for (const [k, v] of a.members) rel.members.set(k, { kind: 'direct', perm: v.perm });
  } else if (sel.type === 'team') {
    const a = teamAccess(sel.key);
    for (const [k, v] of a.members) rel.members.set(k, { kind: v.kind });
    for (const [k, v] of a.repos) rel.repos.set(k, { kind: v.kind, perm: v.perm });
    for (const k of ancestors(sel.key)) rel.teams.set(k, 'inherited');
    for (const k of descendants(sel.key)) rel.teams.set(k, 'inherited');
  }
  return rel;
}

function uniqueKey(base, taken) {
  let k = base || 'item';
  let i = 2;
  while (taken.has(k)) k = `${base}-${i++}`;
  return k;
}
const slugify = (s) => lc(s).trim().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'team';

// ================================================================ mutations, undo/redo

function mutate(fn) {
  const before = JSON.stringify(S.model);
  const result = fn(S.model);
  if (JSON.stringify(S.model) === before) return result;
  S.undo.push(before);
  if (S.undo.length > 200) S.undo.shift();
  S.redo = [];
  afterChange();
  return result;
}
function undo() {
  if (!S.undo.length) return;
  S.redo.push(JSON.stringify(S.model));
  S.model = JSON.parse(S.undo.pop());
  afterChange();
  toast('Undone');
}
function redo() {
  if (!S.redo.length) return;
  S.undo.push(JSON.stringify(S.model));
  S.model = JSON.parse(S.redo.pop());
  afterChange();
  toast('Redone');
}
function afterChange() {
  S.code = null;
  render();
}
const isDirty = () => JSON.stringify(S.model) !== JSON.stringify(S.baseline);

function addMembership(team, login, role = 'member') {
  if (team.members.some((m) => lc(m.login) === lc(login))) return false;
  team.members.push({ login: memberOf(login)?.login ?? login, role, imported: false });
  return true;
}
function addGrant(team, repo, permission) {
  const g = team.repos.find((x) => x.repo === repo);
  if (g) return false;
  team.repos.push({ repo, permission, imported: false });
  return true;
}
function removeTeam(m, key) {
  const t = m.teams.find((x) => x.key === key);
  for (const c of m.teams) if (c.parent === key) c.parent = t.parent; // children move up a level
  m.teams = m.teams.filter((x) => x.key !== key);
}
function removeMember(m, login) {
  m.members = m.members.filter((x) => lc(x.login) !== lc(login));
  for (const t of m.teams) t.members = t.members.filter((x) => lc(x.login) !== lc(login));
}
function removeRepo(m, key) {
  m.repos = m.repos.filter((x) => x.key !== key);
  for (const t of m.teams) t.repos = t.repos.filter((x) => x.repo !== key);
}

// ================================================================ rendering

const AV_COLORS = ['#2f6feb', '#7a4fd6', '#1f883d', '#c4432b', '#9a6700', '#0f7d8c', '#bf3989', '#57606a'];
function avatar(login, cls = '') {
  const m = memberOf(login);
  const name = m?.name || login;
  const initials = (name.match(/\b\w/g) || [login[0]]).slice(0, 2).join('').toUpperCase();
  let h = 0;
  for (const c of lc(login)) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  const img = m?.avatar ? `<img src="${esc(m.avatar)}" alt="" loading="lazy" onerror="this.remove()">` : '';
  return `<span class="av ${cls}" style="background:${AV_COLORS[h % AV_COLORS.length]}">${esc(initials)}${img}</span>`;
}
const permBadge = (p) => `<span class="perm perm-${p}">${PERM_LABEL[p] || p}</span>`;
const REPO_ICON = '<svg viewBox="0 0 16 16" width="14" height="14"><path d="M3 2.5A1.5 1.5 0 0 1 4.5 1H13v11H4.5A1.5 1.5 0 0 0 3 13.5zm0 11A1.5 1.5 0 0 0 4.5 15H13v-3" fill="none" stroke="currentColor" stroke-width="1.4"/></svg>';

function render() {
  buildIndex();
  if (S.sel && !(S.sel.type === 'team' ? teamOf(S.sel.key) : S.sel.type === 'repo' ? repoOf(S.sel.key) : memberOf(S.sel.key))) S.sel = null;
  S.rel = computeRel();
  document.body.classList.toggle('has-sel', !!S.sel);
  renderHeader();
  renderMembers();
  renderRepos();
  renderTeams();
  renderDrawer();
}

function renderHeader() {
  if (!S.model) return;
  $('#orgName').textContent = S.model.settings.owner || 'not set';
  const dirty = isDirty();
  $('#saveBtn').classList.toggle('dirty', dirty);
  $('#saveBtn').textContent = dirty ? 'Save •' : 'Save';
  const st = S.status;
  const pills = [];
  pills.push(st.tokenSource ? `<span class="pill ok" title="Token from ${esc(st.tokenSource)}">GitHub ✓</span>` : `<span class="pill bad" title="Set GITHUB_TOKEN or run gh auth login, then restart the server">No GitHub token</span>`);
  if (!st.terraform) pills.push('<span class="pill bad">Terraform not found</span>');
  if (st.modelSource === 'sample') pills.push('<span class="pill warn" title="Showing sample data. Import your org or save to start.">Sample data</span>');
  if (st.running) pills.push(`<span class="pill warn">${esc(st.running)} running…</span>`);
  else if (st.plan?.valid && !dirty) pills.push(`<span class="pill ok">Plan ready</span>`);
  $('#statusPills').innerHTML = pills.join('');
  const busy = !!(S.running || st.running);
  $('#planBtn').disabled = busy;
  $('#applyBtn').disabled = busy || dirty || !st.plan?.valid || st.plan?.summary?.noChanges;
  $('#applyBtn').title = dirty ? 'Save and plan first' : !st.plan?.valid ? 'Run Plan first' : st.plan?.summary?.noChanges ? 'Nothing to apply' : 'Apply the reviewed plan';
  $('[data-action=undo]').disabled = !S.undo.length;
  $('[data-action=redo]').disabled = !S.redo.length;
  const n = diffModels(S.baseline, S.model).length;
  $('#changeCount').textContent = n || '';
  const tf = $('#tfBadge');
  tf.className = 'badge';
  tf.textContent = '';
  if (st.running || S.running) { tf.textContent = '…'; tf.classList.add('warn'); }
  else if (st.plan?.valid && st.plan.summary && !st.plan.summary.noChanges) {
    const s = st.plan.summary;
    tf.textContent = s.add + s.change + s.destroy + s.import;
    if (s.destroy) tf.classList.add('bad');
  }
}

function matches(f, ...vals) {
  if (!f) return true;
  return vals.some((v) => lc(v || '').includes(f));
}

// Sort rank for "Group highlighted": selected, picked, direct, inherited, then the rest.
function hiRank(type, key, rel) {
  if (S.sel?.type === type && (type === 'member' ? lc(S.sel.key) === key : S.sel.key === key)) return 0;
  if (S.picked[type].has(key)) return 1;
  if (rel?.kind === 'direct') return 2;
  if (rel) return 3;
  return 4;
}

// Jump to the top of a grouped list when the highlight changes, so the group is in view.
const lastHi = { member: '', repo: '' };
function scrollGrouped(type, el) {
  const sig = S.groupHi[type] ? JSON.stringify([S.sel, [...S.picked[type]]]) : '';
  if (sig && sig !== lastHi[type]) el.scrollTop = 0;
  lastHi[type] = sig;
}

function renderMembers() {
  const f = lc(S.filters.member);
  const teamCount = new Map();
  for (const t of S.model.teams) for (const m of t.members) teamCount.set(lc(m.login), (teamCount.get(lc(m.login)) || 0) + 1);
  const list = [...S.model.members]
    .filter((m) => matches(f, m.login, m.name) && (!S.onlyInactive.member || !teamCount.has(lc(m.login))))
    .sort((a, b) => a.login.localeCompare(b.login));
  if (S.groupHi.member) {
    const r = (m) => hiRank('member', lc(m.login), S.rel?.members.get(lc(m.login)));
    list.sort((a, b) => r(a) - r(b)); // stable, so each group stays alphabetical
  }
  const inactiveMembers = S.model.members.filter((m) => !teamCount.has(lc(m.login))).length;
  $('#memberCount').textContent = S.onlyInactive.member ? `${inactiveMembers} of ${S.model.members.length}` : S.model.members.length;
  $('#memberList').innerHTML = list.map((m) => {
    const l = lc(m.login);
    const rel = S.rel?.members.get(l);
    const cls = [
      S.sel?.type === 'member' && lc(S.sel.key) === l ? 'selected' : '',
      S.picked.member.has(l) ? 'picked' : '',
      rel ? `rel-${rel.kind}` : '',
    ].join(' ');
    const n = teamCount.get(l) || 0;
    return `<div class="row ${cls}" draggable="true" data-drag="member" data-select="member" data-key="${esc(m.login)}" title="Drag onto a team">
      ${avatar(m.login)}
      <div class="row-main">
        <div class="row-title"><span>${esc(m.login)}</span>${m.orgRole === 'admin' ? '<span class="tag admin">owner</span>' : ''}${m.managed ? '<span class="tag tf" title="Org membership managed by Terraform">TF</span>' : ''}</div>
        <div class="row-sub">${esc(m.name || '')}${m.name ? ' · ' : ''}${n ? `${n} team${n > 1 ? 's' : ''}` : 'no teams'}</div>
      </div>
      ${rel?.perm ? permBadge(rel.perm) : ''}
    </div>`;
  }).join('') || `<div class="drop-hint" style="padding:12px">No ${S.onlyInactive.member ? 'inactive ' : ''}members${f ? ' match' : ''}.</div>`;
  scrollGrouped('member', $('#memberList'));
}

function renderRepos() {
  const f = lc(S.filters.repo);
  const grantCount = new Map();
  for (const t of S.model.teams) for (const g of t.repos) grantCount.set(g.repo, (grantCount.get(g.repo) || 0) + 1);
  const list = [...S.model.repos]
    .filter((r) => matches(f, r.name, r.description) && (!S.onlyInactive.repo || !grantCount.has(r.key)))
    .sort((a, b) => a.name.localeCompare(b.name));
  if (S.groupHi.repo) {
    const r = (x) => hiRank('repo', x.key, S.rel?.repos.get(x.key));
    list.sort((a, b) => r(a) - r(b));
  }
  const inactiveRepos = S.model.repos.filter((r) => !grantCount.has(r.key)).length;
  $('#repoCount').textContent = S.onlyInactive.repo ? `${inactiveRepos} of ${S.model.repos.length}` : S.model.repos.length;
  $('#repoList').innerHTML = list.map((r) => {
    const rel = S.rel?.repos.get(r.key);
    const cls = [
      S.sel?.type === 'repo' && S.sel.key === r.key ? 'selected' : '',
      S.picked.repo.has(r.key) ? 'picked' : '',
      rel ? `rel-${rel.kind}` : '',
      r.archived ? 'archived' : '',
    ].join(' ');
    const n = grantCount.get(r.key) || 0;
    return `<div class="row ${cls}" draggable="true" data-drag="repo" data-select="repo" data-key="${esc(r.key)}" title="${esc(r.description || r.name)}">
      <span class="repo-ico">${REPO_ICON}</span>
      <div class="row-main">
        <div class="row-title"><span>${esc(r.name)}</span>${r.visibility !== 'private' ? `<span class="tag ${r.visibility === 'public' ? 'public' : ''}">${r.visibility}</span>` : ''}${!r.imported ? '<span class="tag new" title="Will be created by Terraform">new</span>' : ''}${r.archived ? '<span class="tag" title="Archived: left out of Terraform">archived</span>' : ''}</div>
        <div class="row-sub">${n ? `${n} team${n > 1 ? 's' : ''}` : 'no team access'}${r.description ? ' · ' + esc(r.description) : ''}</div>
      </div>
      ${rel?.perm ? permBadge(rel.perm) : ''}
    </div>`;
  }).join('') || `<div class="drop-hint" style="padding:12px">No ${S.onlyInactive.repo ? 'inactive ' : ''}repositories${f ? ' match' : ''}.</div>`;
  scrollGrouped('repo', $('#repoList'));
}

function renderTeams() {
  $('#teamCount').textContent = S.model.teams.length;
  const f = lc(S.filters.team);
  const visible = new Set();
  if (f) {
    for (const t of S.model.teams) {
      if (matches(f, t.name, t.description)) {
        visible.add(t.key);
        for (const a of ancestors(t.key)) visible.add(a);
      }
    }
  }
  const roots = (S.ix.children.get(null) || []).filter((k) => !f || visible.has(k));
  const chart = S.teamView === 'chart';
  for (const b of $$('[data-action=team-view]')) b.setAttribute('aria-pressed', String(b.dataset.key === S.teamView));
  document.body.classList.toggle('team-chart', chart);
  $('#zoomLabel').textContent = `${Math.round(S.zoom * 100)}%`;
  const tree = $('#teamTree');
  tree.classList.toggle('is-chart', chart);
  let html;
  if (!roots.length) html = '';
  else if (chart) {
    html = `<div class="org" style="zoom:${S.zoom}"><ul class="org-root">${roots.map((k) => chartNode(k, f ? visible : null)).join('')}</ul></div>`;
  } else html = roots.map((k) => teamNode(k, f ? visible : null)).join('');
  tree.innerHTML = html || `<div class="empty-tree">${f ? 'No teams match.' : 'No teams yet. Click <b>+ Team</b> or import your organization.'}</div>`;
}

// ---------------------------------------------------------------- org chart view

const AV_STACK = 6;
const REPO_PEEK = 3;

function chartNode(key, visible) {
  const t = teamOf(key);
  const kids = (S.ix.children.get(key) || []).filter((k) => !visible || visible.has(k));
  const collapsed = S.collapsed.has(key) && !visible;
  const rel = S.rel?.teams.get(key);
  const cls = [S.sel?.type === 'team' && S.sel.key === key ? 'selected' : '', rel ? `rel-${rel}` : ''].join(' ');
  const selMember = S.sel?.type === 'member' ? lc(S.sel.key) : null;
  const selRepo = S.sel?.type === 'repo' ? S.sel.key : null;

  const members = [...t.members].sort((a, b) => (a.role === b.role ? a.login.localeCompare(b.login) : a.role === 'maintainer' ? -1 : 1));
  const avs = members.slice(0, AV_STACK).map((m) => `
    <span class="oav ${m.role === 'maintainer' ? 'maint' : ''} ${selMember === lc(m.login) ? 'sel-rel' : ''}" draggable="true" data-drag="membership" data-team="${esc(key)}" data-key="${esc(m.login)}" data-select="member" title="${esc(m.login)}${m.role === 'maintainer' ? ' (maintainer)' : ''}. Drag to move, Ctrl to copy">${avatar(m.login, 'sm')}</span>`).join('');
  const moreMembers = members.length > AV_STACK ? `<span class="omore" title="${esc(members.slice(AV_STACK).map((m) => m.login).join(', '))}">+${members.length - AV_STACK}</span>` : '';

  const repos = [...t.repos].sort((a, b) => rank(b.permission) - rank(a.permission));
  const showAll = S.reposOpen.has(key) || repos.length <= REPO_PEEK + 1;
  const repoPeek = (showAll ? repos : repos.slice(0, REPO_PEEK)).map((g) => `
    <span class="orepo ${selRepo === g.repo ? 'sel-rel' : ''}" draggable="true" data-drag="teamrepo" data-team="${esc(key)}" data-key="${esc(g.repo)}" data-select="repo" title="${esc(repoOf(g.repo)?.name || g.repo)}: ${PERM_LABEL[g.permission]}. Drag to move, Ctrl to copy">
      <i class="pdot perm-${g.permission}"></i><span class="oname">${esc(repoOf(g.repo)?.name || g.repo)}</span>
      <select class="operm perm-${g.permission}" data-action="set-perm" data-team="${esc(key)}" data-key="${esc(g.repo)}" aria-label="Permission for ${esc(repoOf(g.repo)?.name || g.repo)}" title="Change permission">
        ${PERMS.map((p) => `<option value="${p}" ${p === g.permission ? 'selected' : ''}>${PERM_LABEL[p]}</option>`).join('')}
      </select></span>`).join('');
  const moreRepos = showAll
    ? (repos.length > REPO_PEEK + 1 ? `<button class="omore link" data-action="toggle-repos" data-key="${esc(key)}">Show fewer</button>` : '')
    : `<button class="omore link" data-action="toggle-repos" data-key="${esc(key)}" title="${esc(repos.slice(REPO_PEEK).map((g) => repoOf(g.repo)?.name || g.repo).join(', '))}">+${repos.length - REPO_PEEK} more</button>`;

  const body = S.compact ? '' : `
    <div class="obody">
      <div class="oavs">${avs}${moreMembers}${!members.length ? '<span class="drop-hint">No members</span>' : ''}</div>
      ${repos.length ? `<div class="orepos">${repoPeek}${moreRepos}</div>` : ''}
    </div>`;

  // When every child is a leaf, stack them vertically to keep the chart narrow.
  const stack = kids.length > 1 && kids.every((k) => !(S.ix.children.get(k) || []).some((c) => !visible || visible.has(c)));

  return `<li>
    <div class="tcard ocard ${cls}" data-drop="team" data-key="${esc(key)}" data-select="team">
      <div class="ohead" draggable="true" data-drag="team" data-key="${esc(key)}" title="${esc(t.name)}${t.description ? `: ${esc(t.description)}` : ''}. Drag onto another team to nest it">
        <span class="tname">${esc(t.name)}</span>
        ${t.privacy === 'secret' ? '<span class="tag secret">secret</span>' : ''}
        ${!t.imported ? '<span class="tag new">new</span>' : ''}
        <span class="tactions">
          <button data-action="add-child" data-key="${esc(key)}" title="Add child team">＋</button>
          <button data-action="edit-team" data-key="${esc(key)}" title="Edit team">✎</button>
        </span>
      </div>
      <div class="ometa"><span title="Direct members">👤 ${t.members.length}</span><span title="Direct repository grants">▣ ${t.repos.length}</span></div>
      ${body}
      ${kids.length ? `<button class="otoggle" data-action="toggle-collapse" data-key="${esc(key)}" title="${collapsed ? 'Show' : 'Hide'} child teams">${collapsed ? `▸ ${kids.length} team${kids.length > 1 ? 's' : ''}` : '▾'}</button>` : ''}
    </div>
    ${kids.length && !collapsed ? `<ul class="${stack ? 'stack' : ''}">${kids.map((k) => chartNode(k, visible)).join('')}</ul>` : ''}
  </li>`;
}

function setZoom(z) {
  S.zoom = Math.min(1.5, Math.max(0.3, Math.round(z * 100) / 100));
  localStorage.setItem('grm.zoom', String(S.zoom));
  const org = $('#teamTree .org');
  if (org) org.style.zoom = S.zoom;
  $('#zoomLabel').textContent = `${Math.round(S.zoom * 100)}%`;
}

function zoomToFit() {
  const tree = $('#teamTree');
  const org = $('.org', tree);
  if (!org) return;
  org.style.zoom = 1;
  const w = org.scrollWidth;
  const h = org.scrollHeight;
  setZoom(Math.min(1, (tree.clientWidth - 8) / w, Math.max((tree.clientHeight - 8) / h, 0.5)));
}

// Bring every highlighted team into view. Tree view zooms in or out so they fill the panel
// (within the 30–150% zoom range);
// List view has no zoom, so it only scrolls. Either way the group is centred.
function focusHighlighted() {
  if (!S.sel || !S.groupHi.team) return;
  const chart = S.teamView === 'chart';
  const card = chart ? '.ocard' : '.tcard';
  const tree = $('#teamTree');
  const box = () => {
    const cards = [...tree.querySelectorAll(`${card}.selected, ${card}.rel-direct, ${card}.rel-inherited`)];
    if (!cards.length) return null;
    const t = tree.getBoundingClientRect();
    const rs = cards.map((c) => c.getBoundingClientRect());
    const left = Math.min(...rs.map((r) => r.left)) - t.left + tree.scrollLeft;
    const top = Math.min(...rs.map((r) => r.top)) - t.top + tree.scrollTop;
    return { left, top, w: Math.max(...rs.map((r) => r.right)) - t.left + tree.scrollLeft - left, h: Math.max(...rs.map((r) => r.bottom)) - t.top + tree.scrollTop - top };
  };
  let b = box();
  if (!b) return;
  const pad = 24;
  const fit = Math.min((tree.clientWidth - pad) / b.w, (tree.clientHeight - pad) / b.h);
  if (chart && Math.abs(fit - 1) > 0.02) {
    setZoom(S.zoom * fit);
    b = box();
  }
  // Centre the group. When it is taller than the panel, centre on its key card instead:
  // the selected team, else the first direct match (List view), or the top of the group (Tree view).
  let top = b.top + b.h / 2 - tree.clientHeight / 2;
  if (b.h > tree.clientHeight) {
    const key = !chart && (tree.querySelector(`${card}.selected`) || tree.querySelector(`${card}.rel-direct`));
    if (key) {
      const r = key.getBoundingClientRect();
      top = r.top - tree.getBoundingClientRect().top + tree.scrollTop + r.height / 2 - tree.clientHeight / 2;
    } else top = b.top - pad / 2;
  }
  tree.scrollTo({ left: b.left + b.w / 2 - tree.clientWidth / 2, top, behavior: 'smooth' });
}

function teamNode(key, visible) {
  const t = teamOf(key);
  const kids = (S.ix.children.get(key) || []).filter((k) => !visible || visible.has(k));
  const collapsed = S.collapsed.has(key) && !visible;
  const rel = S.rel?.teams.get(key);
  const cls = [S.sel?.type === 'team' && S.sel.key === key ? 'selected' : '', rel ? `rel-${rel}` : ''].join(' ');
  const selMember = S.sel?.type === 'member' ? lc(S.sel.key) : null;
  const selRepo = S.sel?.type === 'repo' ? S.sel.key : null;

  const memberChips = [...t.members].sort((a, b) => a.login.localeCompare(b.login)).map((m) => `
    <span class="chip ${selMember === lc(m.login) ? 'sel-rel' : ''}" draggable="true" data-drag="membership" data-team="${esc(key)}" data-key="${esc(m.login)}" data-select="member" title="Drag to another team to move (Ctrl to copy)">
      ${avatar(m.login, 'sm')}${esc(m.login)}
      <button class="role ${m.role}" data-action="toggle-role" data-team="${esc(key)}" data-key="${esc(m.login)}" title="Click to toggle maintainer">${m.role === 'maintainer' ? 'Maintainer' : 'Member'}</button>
      <button class="x" data-action="remove-membership" data-team="${esc(key)}" data-key="${esc(m.login)}" title="Remove from team" aria-label="Remove ${esc(m.login)} from ${esc(t.name)}">×</button>
    </span>`).join('');

  const repoChips = [...t.repos].sort((a, b) => (repoOf(a.repo)?.name || a.repo).localeCompare(repoOf(b.repo)?.name || b.repo)).map((g) => `
    <span class="chip repo-chip ${selRepo === g.repo ? 'sel-rel' : ''}" draggable="true" data-drag="teamrepo" data-team="${esc(key)}" data-key="${esc(g.repo)}" data-select="repo" title="Drag to another team to move (Ctrl to copy)">
      ${esc(repoOf(g.repo)?.name || g.repo)}
      <select class="perm perm-${g.permission}" data-action="set-perm" data-team="${esc(key)}" data-key="${esc(g.repo)}" aria-label="Permission">
        ${PERMS.map((p) => `<option value="${p}" ${p === g.permission ? 'selected' : ''}>${PERM_LABEL[p]}</option>`).join('')}
      </select>
      <button class="x" data-action="remove-grant" data-team="${esc(key)}" data-key="${esc(g.repo)}" title="Revoke access" aria-label="Revoke">×</button>
    </span>`).join('');

  const inh = S.showInherited ? [...inheritedRepos(key)].map(([repo, v]) => `
    <span class="chip repo-chip inherited" data-select="repo" data-key="${esc(repo)}" title="Inherited from ${esc(teamOf(v.via).name)}">
      ${esc(repoOf(repo)?.name || repo)} ${permBadge(v.perm)} <small>via ${esc(teamOf(v.via).name)}</small>
    </span>`).join('') : '';

  const body = S.compact ? '' : `
    <div class="tbody">
      <div class="tsec"><div class="tsec-label">People</div><div class="chips">${memberChips || '<span class="drop-hint">Drop members here</span>'}</div></div>
      <div class="tsec"><div class="tsec-label">Repos</div><div class="chips">${repoChips}${inh}${!repoChips && !inh ? '<span class="drop-hint">Drop repositories here</span>' : ''}</div></div>
    </div>`;

  return `<div class="tnode">
    <div class="tcard ${cls}" data-drop="team" data-key="${esc(key)}" data-select="team">
      <div class="thead" draggable="true" data-drag="team" data-key="${esc(key)}" title="Drag onto another team to nest it">
        <button class="caret" data-action="toggle-collapse" data-key="${esc(key)}" aria-label="Expand or collapse">${kids.length ? (collapsed ? '▶' : '▼') : ''}</button>
        <span class="grip">⋮⋮</span>
        <span class="tname">${esc(t.name)}</span>
        ${t.privacy === 'secret' ? '<span class="tag secret">secret</span>' : ''}
        ${!t.imported ? '<span class="tag new">new</span>' : ''}
        <span class="tcounts"><span title="Direct members">👤 ${t.members.length}</span><span title="Direct repository grants">▣ ${t.repos.length}</span>${kids.length ? `<span title="Child teams">↳ ${kids.length}</span>` : ''}</span>
        <span class="tactions">
          <button data-action="add-child" data-key="${esc(key)}" title="Add child team">＋</button>
          <button data-action="edit-team" data-key="${esc(key)}" title="Edit team">✎</button>
          <button class="del" data-action="delete-team" data-key="${esc(key)}" title="Delete team">🗑</button>
        </span>
      </div>
      ${body}
    </div>
    ${kids.length && !collapsed ? `<div class="tkids">${kids.map((k) => teamNode(k, visible)).join('')}</div>` : ''}
  </div>`;
}

// ================================================================ drawer

function renderDrawer() {
  const drawer = $('#drawer');
  drawer.classList.toggle('closed', !S.drawerOpen);
  $('#drawerToggle').textContent = S.drawerOpen ? '▾' : '▴';
  for (const b of $$('[data-tab]')) b.setAttribute('aria-selected', String(b.dataset.tab === S.drawerTab));
  if (!S.drawerOpen || !S.model) return;
  const body = $('#drawerBody');
  if (S.drawerTab === 'inspector') body.innerHTML = renderInspector();
  else if (S.drawerTab === 'changes') body.innerHTML = renderChanges();
  else if (S.drawerTab === 'terraform') {
    body.innerHTML = renderTerraform();
    paintOutput();
  } else if (S.drawerTab === 'code') {
    body.innerHTML = renderCode();
    if (!S.code) loadCode();
  }
}

function relItem(attrs, inner) {
  return `<li ${attrs}>${inner}</li>`;
}

function renderInspector() {
  const sel = S.sel;
  if (!sel) {
    const m = S.model;
    const grants = m.teams.reduce((n, t) => n + t.repos.length, 0);
    const memberships = m.teams.reduce((n, t) => n + t.members.length, 0);
    const noTeam = m.members.filter((x) => !m.teams.some((t) => t.members.some((y) => lc(y.login) === lc(x.login)))).length;
    const noAccess = m.repos.filter((r) => !m.teams.some((t) => t.repos.some((g) => g.repo === r.key))).length;
    return `<div>
      <div class="stats">
        <div class="stat"><b>${m.teams.length}</b><span>teams</span></div>
        <div class="stat"><b>${m.members.length}</b><span>members</span></div>
        <div class="stat"><b>${m.repos.length}</b><span>repositories</span></div>
        <div class="stat"><b>${memberships}</b><span>team memberships</span></div>
        <div class="stat"><b>${grants}</b><span>repo grants</span></div>
        <div class="stat"><b>${noTeam}</b><span>members in no team</span></div>
        <div class="stat"><b>${noAccess}</b><span>repos with no team</span></div>
      </div>
      <p class="muted" style="margin:0 0 6px">Click a member, team or repository to see how it is connected. Drag members and repositories onto teams; drag a team onto another to nest it. Changes stay local until you <b>Save</b>, then <b>Plan</b> and <b>Apply</b> with Terraform.</p>
      <div class="legend"><span><i class="sw direct"></i> direct relationship</span><span><i class="sw inh"></i> inherited through team nesting</span><span>${PERMS.map(permBadge).join(' ')}</span></div>
    </div>`;
  }

  if (sel.type === 'member') {
    const m = memberOf(sel.key);
    const a = memberAccess(m.login);
    const teams = [...a.teams].sort((x, y) => (x[1].kind === y[1].kind ? 0 : x[1].kind === 'direct' ? -1 : 1));
    const repos = [...a.repos].sort((x, y) => rank(y[1].perm) - rank(x[1].perm));
    return `<div class="insp">
      <div>
        <h3>${avatar(m.login)} ${esc(m.login)}</h3>
        <dl class="kv">
          <dt>Name</dt><dd>${esc(m.name || '—')}</dd>
          <dt>Org role</dt><dd>${m.orgRole === 'admin' ? 'Owner' : 'Member'}</dd>
          <dt>Membership</dt><dd>${m.managed ? 'Managed by Terraform' : 'Not managed (referenced only)'}</dd>
        </dl>
        <div class="actions">
          <button data-action="edit-member" data-key="${esc(m.login)}">Edit</button>
          <button data-action="delete-member" data-key="${esc(m.login)}">${m.managed ? 'Remove from org' : 'Remove'}</button>
        </div>
      </div>
      <div><h4>Teams (${teams.length})</h4><ul class="rel-list">${teams.map(([k, v]) => relItem(`data-select="team" data-key="${esc(k)}"`,
        `<span class="grow">${esc(teamPath(k))}</span><span class="via">${v.kind === 'direct' ? (v.role === 'maintainer' ? 'maintainer' : 'member') : `inherited via ${esc(teamOf(v.via).name)}`}</span>`)).join('') || '<li class="muted">Not in any team</li>'}</ul></div>
      <div><h4>Effective repository access (${repos.length})</h4><ul class="rel-list">${repos.map(([k, v]) => relItem(`data-select="repo" data-key="${esc(k)}"`,
        `${permBadge(v.perm)}<span class="grow">${esc(repoOf(k)?.name || k)}</span><span class="via">via ${esc(teamOf(v.via).name)}</span>`)).join('') || '<li class="muted">No repository access through teams</li>'}</ul></div>
    </div>`;
  }

  if (sel.type === 'repo') {
    const r = repoOf(sel.key);
    const a = repoAccess(r.key);
    const teams = [...a.teams].sort((x, y) => rank(y[1].perm) - rank(x[1].perm));
    const members = [...a.members].sort((x, y) => rank(y[1].perm) - rank(x[1].perm) || x[0].localeCompare(y[0]));
    return `<div class="insp">
      <div>
        <h3><span class="repo-ico">${REPO_ICON}</span> ${esc(r.name)}</h3>
        <dl class="kv">
          <dt>Description</dt><dd>${esc(r.description || '—')}</dd>
          <dt>Visibility</dt><dd>${esc(r.visibility)}${r.archived ? ' · archived' : ''}</dd>
          <dt>Default branch</dt><dd>${esc(r.settings?.defaultBranch || 'main')}${r.settings?.ruleset !== false ? ' · protected by ruleset' : ''}</dd>
          ${r.settings?.topics?.length ? `<dt>Topics</dt><dd>${r.settings.topics.map(esc).join(', ')}</dd>` : ''}
          <dt>Terraform</dt><dd>${r.archived ? 'Archived: left out of Terraform' : r.imported ? 'Managed by the github_repository module' : 'Will be created by the github_repository module'}</dd>
        </dl>
        <div class="actions">
          <button data-action="edit-repo" data-key="${esc(r.key)}">Edit</button>
          <button data-action="delete-repo" data-key="${esc(r.key)}">Remove</button>
        </div>
      </div>
      <div><h4>Teams with access (${teams.length})</h4><ul class="rel-list">${teams.map(([k, v]) => relItem(`data-select="team" data-key="${esc(k)}"`,
        `${permBadge(v.effective && rank(v.effective) > rank(v.perm) ? v.effective : v.perm)}<span class="grow">${esc(teamPath(k))}</span><span class="via">${v.kind === 'direct' ? 'direct' : `inherited from ${esc(teamOf(v.via).name)}`}</span>`)).join('') || '<li class="muted">No team has access</li>'}</ul></div>
      <div><h4>Members with access (${members.length})</h4><ul class="rel-list">${members.map(([k, v]) => relItem(`data-select="member" data-key="${esc(memberOf(k)?.login || k)}"`,
        `${permBadge(v.perm)}${avatar(k, 'sm')}<span class="grow">${esc(memberOf(k)?.login || k)}</span><span class="via">via ${esc(teamOf(v.via).name)}</span>`)).join('') || '<li class="muted">Nobody, through teams</li>'}</ul></div>
    </div>`;
  }

  const t = teamOf(sel.key);
  const a = teamAccess(t.key);
  const kids = S.ix.children.get(t.key) || [];
  const members = [...a.members].sort((x, y) => (x[1].kind === y[1].kind ? x[0].localeCompare(y[0]) : x[1].kind === 'direct' ? -1 : 1));
  const repos = [...a.repos].sort((x, y) => rank(y[1].perm) - rank(x[1].perm));
  return `<div class="insp">
    <div>
      <h3>${esc(t.name)} ${t.privacy === 'secret' ? '<span class="tag secret">secret</span>' : ''}</h3>
      <dl class="kv">
        <dt>Path</dt><dd>${esc(teamPath(t.key))}</dd>
        <dt>Description</dt><dd>${esc(t.description || '—')}</dd>
        <dt>Slug</dt><dd>${esc(t.slug || slugify(t.name))}${t.id ? ` · id ${esc(t.id)}` : ' · new'}</dd>
        <dt>Child teams</dt><dd>${kids.length ? kids.map((k) => esc(teamOf(k).name)).join(', ') : '—'}</dd>
      </dl>
      <div class="actions">
        <button data-action="edit-team" data-key="${esc(t.key)}">Edit</button>
        <button data-action="add-child" data-key="${esc(t.key)}">Add child team</button>
        <button data-action="delete-team" data-key="${esc(t.key)}">Delete</button>
      </div>
    </div>
    <div><h4>People with this team's access (${members.length})</h4><ul class="rel-list">${members.map(([k, v]) => relItem(`data-select="member" data-key="${esc(memberOf(k)?.login || k)}"`,
      `${avatar(k, 'sm')}<span class="grow">${esc(memberOf(k)?.login || k)}</span><span class="via">${v.kind === 'direct' ? v.role : `via child team ${esc(teamOf(v.via).name)}`}</span>`)).join('') || '<li class="muted">No members</li>'}</ul></div>
    <div><h4>Repository access (${repos.length})</h4><ul class="rel-list">${repos.map(([k, v]) => relItem(`data-select="repo" data-key="${esc(k)}"`,
      `${permBadge(v.perm)}<span class="grow">${esc(repoOf(k)?.name || k)}</span><span class="via">${v.kind === 'direct' ? 'direct' : `inherited from ${esc(teamOf(v.via).name)}`}</span>`)).join('') || '<li class="muted">No repositories</li>'}</ul></div>
  </div>`;
}

/** Human-readable differences between the saved model and the working copy. */
function diffModels(a, b) {
  if (!a || !b) return [];
  const out = [];
  const push = (op, text, danger = false) => out.push({ op, text, danger });
  if (a.settings.owner !== b.settings.owner) push('change', `organization: ${a.settings.owner || '—'} → ${b.settings.owner || '—'}`);

  const am = new Map(a.members.map((x) => [lc(x.login), x]));
  const bm = new Map(b.members.map((x) => [lc(x.login), x]));
  for (const [k, x] of bm) {
    const o = am.get(k);
    if (!o) push(x.imported ? 'import' : 'add', `member ${x.login}${x.managed && !x.imported ? ' (org invitation will be sent)' : ''}`);
    else {
      if (o.orgRole !== x.orgRole) push('change', `member ${x.login} org role: ${o.orgRole} → ${x.orgRole}`, x.managed);
      if (o.managed !== x.managed) push('change', `member ${x.login}: ${x.managed ? 'now managed by Terraform' : 'no longer managed'}`);
    }
  }
  for (const [k, o] of am) if (!bm.has(k)) push('remove', `member ${o.login}${o.managed ? ' (REMOVED FROM ORGANIZATION)' : ''}`, o.managed);

  const ar = new Map(a.repos.map((x) => [x.key, x]));
  const br = new Map(b.repos.map((x) => [x.key, x]));
  for (const [k, x] of br) {
    const o = ar.get(k);
    if (!o) push(x.imported ? 'import' : 'add', `repository ${x.name}${!x.imported ? ' (will be created)' : ''}`);
    else {
      for (const f of ['name', 'description', 'visibility']) if (o[f] !== x[f]) push('change', `repository ${x.name} ${f}: ${o[f] || '—'} → ${x[f] || '—'}`, f === 'visibility');
      const os = o.settings || {}, xs = x.settings || {};
      if ((os.defaultBranch || 'main') !== (xs.defaultBranch || 'main')) push('change', `repository ${x.name} default branch: ${os.defaultBranch || 'main'} → ${xs.defaultBranch || 'main'}`);
      if ((os.topics || []).join() !== (xs.topics || []).join()) push('change', `repository ${x.name} topics: ${(os.topics || []).join(', ') || '—'} → ${(xs.topics || []).join(', ') || '—'}`);
      if ((os.ruleset !== false) !== (xs.ruleset !== false)) push(xs.ruleset !== false ? 'add' : 'remove', `repository ${x.name} default-branch ruleset`, xs.ruleset === false);
    }
  }
  for (const [k, o] of ar) if (!br.has(k)) push('remove', `repository ${o.name}${o.imported && !o.archived ? ' (WILL BE ARCHIVED ON GITHUB)' : ''}`, o.imported && !o.archived);

  const at = new Map(a.teams.map((x) => [x.key, x]));
  const bt = new Map(b.teams.map((x) => [x.key, x]));
  const tname = (k) => bt.get(k)?.name || at.get(k)?.name || k;
  for (const [k, x] of bt) {
    const o = at.get(k);
    if (!o) {
      push(x.imported ? 'import' : 'add', `team ${x.name}${x.parent ? ` under ${tname(x.parent)}` : ''}`);
      continue;
    }
    if (o.name !== x.name) push('change', `team ${o.name} renamed → ${x.name}`);
    if (o.description !== x.description) push('change', `team ${x.name} description`);
    if (o.privacy !== x.privacy) push('change', `team ${x.name} privacy: ${o.privacy} → ${x.privacy}`);
    if (o.parent !== x.parent) push('change', `team ${x.name} parent: ${o.parent ? tname(o.parent) : 'top level'} → ${x.parent ? tname(x.parent) : 'top level'}`);
  }
  for (const [k, o] of at) if (!bt.has(k)) push('remove', `team ${o.name} (team will be deleted)`, true);

  const mem = (m) => new Map(m.teams.flatMap((t) => t.members.map((x) => [`${t.key}\u0000${lc(x.login)}`, { t: t.key, x }])));
  const am2 = mem(a), bm2 = mem(b);
  for (const [k, v] of bm2) {
    const o = am2.get(k);
    if (!o) push(v.x.imported ? 'import' : 'add', `${v.x.login} → ${tname(v.t)} (${v.x.role})`);
    else if (o.x.role !== v.x.role) push('change', `${v.x.login} in ${tname(v.t)}: ${o.x.role} → ${v.x.role}`);
  }
  for (const [k, v] of am2) if (!bm2.has(k)) push('remove', `${v.x.login} from ${tname(v.t)}`);

  const rname = (k) => br.get(k)?.name || ar.get(k)?.name || k;
  const gr = (m) => new Map(m.teams.flatMap((t) => t.repos.map((g) => [`${t.key}\u0000${g.repo}`, { t: t.key, g }])));
  const ag = gr(a), bg = gr(b);
  for (const [k, v] of bg) {
    const o = ag.get(k);
    if (!o) push(v.g.imported ? 'import' : 'add', `${tname(v.t)} → ${rname(v.g.repo)} (${PERM_LABEL[v.g.permission]})`);
    else if (o.g.permission !== v.g.permission) push('change', `${tname(v.t)} on ${rname(v.g.repo)}: ${PERM_LABEL[o.g.permission]} → ${PERM_LABEL[v.g.permission]}`);
  }
  for (const [k, v] of ag) if (!bg.has(k)) push('remove', `${tname(v.t)} loses access to ${rname(v.g.repo)}`);
  return out;
}

function renderChanges() {
  const d = diffModels(S.baseline, S.model);
  const sym = { add: '+', remove: '−', change: '~', import: '⇣' };
  const counts = d.reduce((c, x) => ((c[x.op] = (c[x.op] || 0) + 1), c), {});
  return `<div class="toolbar">
      <button class="primary" data-action="save" ${d.length ? '' : 'disabled'}>Save ${d.length} change${d.length === 1 ? '' : 's'}</button>
      <button data-action="discard" ${d.length ? '' : 'disabled'}>Discard</button>
      <span class="muted">${d.length ? Object.entries(counts).map(([k, v]) => `${v} ${k}`).join(' · ') : 'No unsaved changes. The saved model matches what you see.'}</span>
    </div>
    <ul class="changes">${d.map((x) => `<li class="${x.op} ${x.danger ? 'danger' : ''}"><span class="op">${sym[x.op]}</span><span>${esc(x.text)}</span></li>`).join('')}</ul>`;
}

function renderTerraform() {
  const st = S.status;
  const s = st.plan?.summary;
  const busy = !!(S.running || st.running);
  const planInfo = st.plan?.valid
    ? s
      ? s.noChanges
        ? '<span class="pill ok">No changes: GitHub matches the model</span>'
        : `<span class="plan-summary">${s.import ? `<span class="pill">${s.import} to import</span>` : ''}<span class="pill ok">${s.add} to add</span><span class="pill warn">${s.change} to change</span><span class="pill ${s.destroy ? 'bad' : ''}">${s.destroy} to destroy</span></span>`
      : '<span class="pill">Plan ready</span>'
    : `<span class="muted">${isDirty() ? 'Unsaved changes. Plan will save first.' : 'No current plan.'}</span>`;
  return `<div class="toolbar">
      <button data-action="plan" ${busy ? 'disabled' : ''}>${isDirty() ? 'Save & Plan' : 'Plan'}</button>
      <button class="primary" data-action="apply" ${busy || isDirty() || !st.plan?.valid || s?.noChanges ? 'disabled' : ''}>Apply plan</button>
      ${busy ? '<button data-action="cancel-run">Cancel</button>' : ''}
      ${planInfo}
      <span class="spacer"></span>
      <span class="muted" title="${esc(st.tfDir || '')}">${esc(st.terraform || 'terraform not found')}${st.initialized ? '' : ' · will run init'}</span>
    </div>
    <pre class="tf-out" id="tfOut"></pre>`;
}

function paintOutput() {
  const el = $('#tfOut');
  if (!el) return;
  const text = S.tfOutput || 'Terraform output appears here. Plan shows exactly what will change in GitHub; Apply only runs the plan you reviewed.';
  el.innerHTML = text.split('\n').map((line) => {
    const e = esc(line);
    if (/^\$ terraform/.test(line)) return `<span class="ln-cmd">${e}</span>`;
    if (/^\s*\+ |will be created|will be imported/.test(line)) return `<span class="ln-add">${e}</span>`;
    if (/^\s*- |will be destroyed|must be replaced|Error/.test(line)) return `<span class="ln-del">${e}</span>`;
    if (/^\s*~ |will be updated/.test(line)) return `<span class="ln-chg">${e}</span>`;
    return e;
  }).join('\n');
  const body = $('#drawerBody');
  body.scrollTop = body.scrollHeight;
}

function renderCode() {
  if (!S.code) return '<p class="muted">Generating…</p>';
  const files = { ...S.code.files, 'providers.tf': S.code.providers };
  const names = Object.keys(files);
  if (!names.includes(S.codeFile)) S.codeFile = names[0];
  return `${S.code.errors?.length ? `<ul class="errors">${S.code.errors.map((e) => `<li>${esc(e)}</li>`).join('')}</ul>` : ''}
    <div class="code-files">${names.map((n) => `<button class="${n === S.codeFile ? 'active' : ''}" data-action="code-file" data-key="${esc(n)}">${esc(n)}</button>`).join('')}
    <span class="muted" style="align-self:center;margin-left:8px">Preview of the unsaved model. Files are written to the terraform folder on save.</span></div>
    <pre class="tf-out">${esc(files[S.codeFile])}</pre>`;
}

async function loadCode() {
  try {
    S.code = await api('/api/terraform/preview', { method: 'POST', body: { model: S.model } });
  } catch (e) {
    S.code = { files: {}, errors: [e.message], providers: '' };
  }
  if (S.drawerTab === 'code') renderDrawer();
}

// ================================================================ dialogs & toasts

function toast(msg, bad = false) {
  const el = document.createElement('div');
  el.className = `toast ${bad ? 'bad' : ''}`;
  el.textContent = msg;
  $('#toasts').append(el);
  setTimeout(() => el.remove(), bad ? 6000 : 2600);
}

/**
 * fields: [{ name, label, type: text|textarea|select|checkbox, value, options, hint, disabled }]
 * validate(values) returns an error string or nothing.
 */
function openForm({ title, intro = '', fields = [], submit = 'Save', danger = false, validate }) {
  const dlg = $('#dlg');
  dlg.innerHTML = `<form method="dialog">
    <div class="dlg-head">${esc(title)}</div>
    <div class="dlg-body">
      ${intro ? `<p>${intro}</p>` : ''}
      ${fields.map((f) => {
        const id = `f_${f.name}`;
        if (f.type === 'checkbox') {
          return `<label class="field check"><input type="checkbox" id="${id}" name="${f.name}" ${f.value ? 'checked' : ''} ${f.disabled ? 'disabled' : ''}><span>${esc(f.label)}${f.hint ? `<br><small>${esc(f.hint)}</small>` : ''}</span></label>`;
        }
        const control = f.type === 'textarea'
          ? `<textarea id="${id}" name="${f.name}">${esc(f.value)}</textarea>`
          : f.type === 'select'
            ? `<select id="${id}" name="${f.name}" ${f.disabled ? 'disabled' : ''}>${f.options.map(([v, l]) => `<option value="${esc(v)}" ${v === f.value ? 'selected' : ''}>${esc(l)}</option>`).join('')}</select>`
            : `<input type="text" id="${id}" name="${f.name}" value="${esc(f.value)}" ${f.disabled ? 'disabled' : ''} autocomplete="off" spellcheck="false">`;
        return `<label class="field"><span>${esc(f.label)}</span>${control}${f.hint ? `<small>${esc(f.hint)}</small>` : ''}</label>`;
      }).join('')}
      <div class="dlg-error"></div>
    </div>
    <div class="dlg-foot">
      <button value="cancel" formnovalidate>Cancel</button>
      <button value="ok" class="${danger ? 'danger' : 'primary'}">${esc(submit)}</button>
    </div>
  </form>`;
  return new Promise((resolve) => {
    const form = $('form', dlg);
    const read = () => Object.fromEntries(fields.map((f) => {
      const el = form.elements[f.name];
      return [f.name, f.type === 'checkbox' ? el.checked : el.value.trim()];
    }));
    form.addEventListener('submit', (e) => {
      if (e.submitter?.value !== 'ok') return;
      const values = read();
      const err = validate?.(values);
      if (err) {
        e.preventDefault();
        $('.dlg-error', dlg).textContent = err;
      }
    });
    dlg.addEventListener('close', () => resolve(dlg.returnValue === 'ok' ? read() : null), { once: true });
    dlg.returnValue = '';
    dlg.showModal();
    const first = $('input:not([type=checkbox]):not(:disabled), textarea, select', dlg);
    first?.focus();
    first?.select?.();
  });
}

const confirmDialog = (title, html, submit = 'Confirm', danger = true) => openForm({ title, intro: html, submit, danger }).then((v) => !!v);

// ================================================================ actions

const ORG_RE = /^[A-Za-z0-9-]{1,39}$/;
// Enterprise managed users have an underscore suffix, e.g. "jane-doe_acme".
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;

function teamParentOptions(excludeKey) {
  const banned = excludeKey ? new Set([excludeKey, ...descendants(excludeKey)]) : new Set();
  const opts = [['', '— none (top level) —']];
  const walk = (p, depth) => {
    for (const k of S.ix.children.get(p) || []) {
      if (!banned.has(k)) opts.push([k, `${'  '.repeat(depth)}${depth ? '└ ' : ''}${teamOf(k).name}`]);
      walk(k, depth + 1);
    }
  };
  walk(null, 0);
  return opts;
}

async function teamForm(existing, parentKey = null) {
  const t = existing || { name: '', description: '', privacy: 'closed', parent: parentKey };
  const v = await openForm({
    title: existing ? `Edit team ${t.name}` : 'New team',
    fields: [
      { name: 'name', label: 'Team name', value: t.name, disabled: !!existing?.imported,
        hint: existing?.imported ? 'The Terraform module identifies teams by name, so renaming an existing team would delete and recreate it. Rename it on GitHub, then import again.' : '' },
      { name: 'description', label: 'Description', type: 'textarea', value: t.description },
      { name: 'parent', label: 'Parent team', type: 'select', value: t.parent || '', options: teamParentOptions(existing?.key) },
      { name: 'privacy', label: 'Visibility', type: 'select', value: t.privacy, options: [['closed', 'Visible: everyone in the org can see it'], ['secret', 'Secret: only members can see it']], hint: 'Nested teams (with a parent or children) must be visible.' },
    ],
    validate: (x) => {
      if (existing?.imported) x.name = existing.name;
      if (!x.name) return 'Enter a team name.';
      if (S.model.teams.some((o) => o !== existing && lc(o.name) === lc(x.name))) return 'A team with that name already exists.';
      const nested = x.parent || (existing && (S.ix.children.get(existing.key) || []).length);
      if (x.privacy === 'secret' && nested) return 'Secret teams cannot be nested. Choose Visible or remove the parent.';
    },
  });
  if (!v) return;
  mutate((m) => {
    if (existing) {
      const tt = m.teams.find((x) => x.key === existing.key);
      Object.assign(tt, { name: existing.imported ? tt.name : v.name, description: v.description, privacy: v.privacy, parent: v.parent || null });
    } else {
      const key = uniqueKey(slugify(v.name), new Set(m.teams.map((x) => x.key)));
      m.teams.push({ key, id: null, slug: '', name: v.name, description: v.description, privacy: v.privacy, parent: v.parent || null, imported: false, members: [], repos: [] });
      S.sel = { type: 'team', key };
      if (v.parent) S.collapsed.delete(v.parent);
    }
  });
}

async function memberForm(existing) {
  const x = existing || { login: '', name: '', orgRole: 'member', managed: true };
  const v = await openForm({
    title: existing ? `Edit member ${x.login}` : 'Add member',
    fields: [
      { name: 'login', label: 'GitHub username', value: x.login, disabled: !!existing },
      { name: 'name', label: 'Display name (only shown here)', value: x.name },
      { name: 'orgRole', label: 'Organization role', type: 'select', value: x.orgRole, options: [['member', 'Member'], ['admin', 'Owner']] },
      { name: 'managed', label: 'Manage organization membership with Terraform', type: 'checkbox', value: x.managed, hint: 'New people are sent an org invitation. Removing a managed member removes them from the organization.' },
    ],
    validate: (f) => {
      if (existing) return;
      if (!LOGIN_RE.test(f.login)) return 'Enter a valid GitHub username.';
      if (memberOf(f.login)) return 'That member is already listed.';
    },
  });
  if (!v) return;
  mutate((m) => {
    if (existing) {
      Object.assign(m.members.find((y) => lc(y.login) === lc(existing.login)), { name: v.name, orgRole: v.orgRole, managed: v.managed });
    } else {
      m.members.push({ login: v.login, name: v.name, avatar: '', orgRole: v.orgRole, managed: v.managed, imported: false });
      S.sel = { type: 'member', key: v.login };
    }
  });
}

// Every repository goes through the github_repository Terraform module. Settings not shown
// here keep the values read from GitHub (or the module defaults for new repositories).
async function repoForm(existing) {
  const r = existing || { name: '', description: '', visibility: 'private', imported: false, settings: { ruleset: true } };
  const st = r.settings || {};
  const nameLocked = !!existing?.imported;
  const v = await openForm({
    title: existing ? `Edit repository ${r.name}` : 'Add repository',
    intro: existing ? '' : 'The repository is created by Terraform when you apply.',
    fields: [
      { name: 'name', label: 'Repository name', value: r.name, disabled: nameLocked,
        hint: nameLocked ? 'The Terraform module identifies repositories by name, so renaming here would archive this one and create a new one. Rename it on GitHub, then import again.' : '' },
      { name: 'description', label: 'Description', type: 'textarea', value: r.description },
      { name: 'visibility', label: 'Visibility', type: 'select', value: r.visibility, options: [['private', 'Private'], ['internal', 'Internal'], ['public', 'Public']],
        hint: 'The module\'s OPA policy rejects public repositories in CI.' },
      { name: 'defaultBranch', label: 'Default branch', value: st.defaultBranch || 'main' },
      { name: 'topics', label: 'Topics (comma-separated)', value: (st.topics || []).join(', ') },
      { name: 'ruleset', label: 'Protect the default branch with the module\'s ruleset', type: 'checkbox', value: st.ruleset !== false,
        hint: 'Pull requests with 1 approval and code-owner review, linear history, no force pushes.' },
    ],
    validate: (f) => {
      const name = nameLocked ? existing.name : f.name;
      if (!REPO_RE.test(name)) return 'Use letters, digits, dots, hyphens and underscores.';
      if (S.model.repos.some((o) => o !== existing && lc(o.name) === lc(name))) return 'A repository with that name is already listed.';
      if (!/^[A-Za-z0-9._/-]{1,250}$/.test(f.defaultBranch)) return 'Enter a valid default branch name.';
      const bad = topicList(f.topics).find((t) => !/^[a-z0-9][a-z0-9-]{0,49}$/.test(t));
      if (bad) return `Topic "${bad}" is invalid: use lowercase letters, digits and hyphens.`;
    },
  });
  if (!v) return;
  const settings = { ...st, defaultBranch: v.defaultBranch, topics: topicList(v.topics), ruleset: v.ruleset };
  mutate((m) => {
    if (existing) {
      const rr = m.repos.find((y) => y.key === existing.key);
      Object.assign(rr, { name: nameLocked ? rr.name : v.name, description: v.description, visibility: v.visibility, managed: true, settings });
    } else {
      const key = uniqueKey(v.name, new Set(m.repos.map((y) => y.key)));
      m.repos.push({ key, name: v.name, description: v.description, visibility: v.visibility, managed: true, imported: false, archived: false, settings });
      S.sel = { type: 'repo', key };
    }
  });
}

const topicList = (s) => String(s || '').split(',').map((t) => t.trim().toLowerCase()).filter(Boolean);

async function save() {
  try {
    const res = await api('/api/model', { method: 'PUT', body: { model: S.model } });
    S.model = res.model;
    S.baseline = clone(res.model);
    toast('Saved. Terraform files regenerated.');
    render();
    await refreshStatus();
    return true;
  } catch (e) {
    const errs = e.details?.errors;
    if (errs?.length) {
      await openForm({ title: 'Cannot save yet', intro: `<ul class="errors">${errs.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`, submit: 'OK' });
    } else toast(e.message, true);
    return false;
  }
}

async function streamRun(kind) {
  S.drawerOpen = true;
  S.drawerTab = 'terraform';
  S.running = kind;
  S.tfOutput = '';
  render();
  let ok = false;
  try {
    const res = await fetch(`/api/terraform/${kind}`, { method: 'POST', headers: { 'X-GRM': '1' } });
    if (!res.ok) {
      const j = await res.json().catch(() => ({}));
      throw new Error(j.error || res.statusText);
    }
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      S.tfOutput += dec.decode(value, { stream: true });
      paintOutput();
    }
    const m = S.tfOutput.match(/__EXIT__ (\d+)\s*$/);
    ok = m && m[1] === '0';
    S.tfOutput = S.tfOutput.replace(/\n__EXIT__ \d+\s*$/, `\n\n${ok ? '✔ ' + kind + ' finished' : '✖ ' + kind + ' failed'}`);
  } catch (e) {
    S.tfOutput += `\n✖ ${e.message}`;
    toast(e.message, true);
  }
  S.running = null;
  await refreshStatus();
  renderDrawer();
  return ok;
}

async function plan() {
  if (!S.model.settings.owner) {
    toast('Set the GitHub organization first.', true);
    return editOrg();
  }
  if (isDirty() && !(await save())) return;
  const ok = await streamRun('plan');
  if (ok) {
    const s = S.status.plan?.summary;
    toast(s ? (s.noChanges ? 'Plan: no changes' : `Plan: +${s.add} ~${s.change} −${s.destroy}${s.import ? ` ⇣${s.import}` : ''}`) : 'Plan finished');
  }
}

async function apply() {
  const s = S.status.plan?.summary;
  const go = await confirmDialog(
    `Apply changes to ${S.model.settings.owner}?`,
    `This applies the reviewed plan to GitHub.${s ? `<br><br><b>${s.import} import · ${s.add} add · ${s.change} change · ${s.destroy} destroy</b>` : ''}${s?.destroy ? '<br><br><b style="color:var(--danger)">The plan destroys resources. Check the plan output before you continue.</b>' : ''}`,
    'Apply',
    !!s?.destroy,
  );
  if (!go) return;
  const ok = await streamRun('apply');
  toast(ok ? 'Applied to GitHub' : 'Apply failed. See the Terraform output.', !ok);
}

async function importOrg() {
  const v = await openForm({
    title: 'Import from GitHub',
    intro: 'Loads teams, members, repositories and team access from the organization. It replaces the current working model; nothing is saved until you click Save. You can undo this.',
    fields: [{ name: 'owner', label: 'Organization', value: S.model.settings.owner }],
    submit: 'Import',
    validate: (x) => (!ORG_RE.test(x.owner) ? 'Enter a valid organization name.' : undefined),
  });
  if (!v) return;
  toast(`Importing ${v.owner}…`);
  try {
    const res = await api('/api/import', { method: 'POST', body: { owner: v.owner } });
    S.undo.push(JSON.stringify(S.model));
    S.redo = [];
    S.model = res.model;
    S.sel = null;
    S.picked.member.clear();
    S.picked.repo.clear();
    S.code = null;
    const s = res.summary;
    toast(`Imported ${s.teams} teams, ${s.members} members, ${s.repos} repositories. Review, then Save.`);
    S.drawerTab = 'changes';
    S.drawerOpen = true;
    render();
  } catch (e) {
    toast(e.message, true);
  }
}

async function editOrg() {
  const v = await openForm({
    title: 'GitHub organization',
    fields: [{ name: 'owner', label: 'Organization login', value: S.model.settings.owner, hint: 'Terraform runs against this organization.' }],
    validate: (x) => (!ORG_RE.test(x.owner) ? 'Enter a valid organization name.' : undefined),
  });
  if (v) mutate((m) => { m.settings.owner = v.owner; });
}

async function deleteTeam(key) {
  const t = teamOf(key);
  const kids = S.ix.children.get(key) || [];
  const ok = await confirmDialog(`Delete team ${t.name}?`,
    `${t.imported ? '<b>The team will be deleted from GitHub</b> when you apply.' : 'The team has not been created yet.'} Its ${t.members.length} memberships and ${t.repos.length} repository grants go with it.${kids.length ? ` Its ${kids.length} child team(s) move up to ${t.parent ? esc(teamOf(t.parent).name) : 'the top level'}.` : ''}`,
    'Delete team');
  if (ok) mutate((m) => removeTeam(m, key));
}

async function deleteMember(login) {
  const m = memberOf(login);
  const ok = await confirmDialog(`Remove ${m.login}?`,
    m.managed ? `<b>${esc(m.login)} will be removed from the organization</b> when you apply, along with all team memberships.` : `${esc(m.login)} is removed from all teams in this model. Their organization membership is not managed here and stays as it is.`,
    'Remove');
  if (ok) mutate((mm) => removeMember(mm, login));
}

async function deleteRepo(key) {
  const r = repoOf(key);
  const ok = await confirmDialog(`Remove ${r.name}?`,
    r.archived ? 'It is archived, so Terraform does not manage it. It is only removed from this list.'
      : r.imported ? `<b>The repository will be archived on GitHub</b> when you apply (the module sets archive_on_destroy), and all team access is revoked.`
      : 'The repository has not been created yet.',
    'Remove');
  if (ok) mutate((m) => removeRepo(m, key));
}

// ================================================================ events: clicks

document.addEventListener('click', async (e) => {
  const actionEl = elOf(e.target)?.closest('[data-action]');
  if (actionEl && actionEl.tagName !== 'SELECT') {
    const { action, key, team } = actionEl.dataset;
    e.stopPropagation();
    switch (action) {
      case 'undo': return undo();
      case 'redo': return redo();
      case 'save': return save();
      case 'plan': return plan();
      case 'apply': return apply();
      case 'import': return importOrg();
      case 'edit-org': return editOrg();
      case 'cancel-run': return api('/api/terraform/cancel', { method: 'POST' });
      case 'add-team': return teamForm(null);
      case 'add-child': return teamForm(null, key);
      case 'edit-team': return teamForm(teamOf(key));
      case 'delete-team': return deleteTeam(key);
      case 'add-member': return memberForm(null);
      case 'edit-member': return memberForm(memberOf(key));
      case 'delete-member': return deleteMember(key);
      case 'add-repo': return repoForm(null);
      case 'edit-repo': return repoForm(repoOf(key));
      case 'delete-repo': return deleteRepo(key);
      case 'toggle-collapse':
        S.collapsed.has(key) ? S.collapsed.delete(key) : S.collapsed.add(key);
        return renderTeams();
      case 'toggle-repos':
        S.reposOpen.has(key) ? S.reposOpen.delete(key) : S.reposOpen.add(key);
        return renderTeams();
      case 'expand-all':
        S.collapsed.clear();
        return renderTeams();
      case 'collapse-all':
        for (const t of S.model.teams) if ((S.ix.children.get(t.key) || []).length) S.collapsed.add(t.key);
        return renderTeams();
      case 'team-view':
        if (S.teamView === key) return;
        S.teamView = key;
        localStorage.setItem('grm.teamView', key);
        renderTeams();
        if (key === 'chart') zoomToFit();
        return;
      case 'zoom-in': return setZoom(S.zoom + 0.1);
      case 'zoom-out': return setZoom(S.zoom - 0.1);
      case 'zoom-fit': return zoomToFit();
      case 'toggle-role':
        return mutate((m) => {
          const x = m.teams.find((t) => t.key === team).members.find((y) => lc(y.login) === lc(key));
          x.role = x.role === 'maintainer' ? 'member' : 'maintainer';
        });
      case 'remove-membership':
        return mutate((m) => {
          const t = m.teams.find((y) => y.key === team);
          t.members = t.members.filter((y) => lc(y.login) !== lc(key));
        });
      case 'remove-grant':
        return mutate((m) => {
          const t = m.teams.find((y) => y.key === team);
          t.repos = t.repos.filter((y) => y.repo !== key);
        });
      case 'discard':
        if (await confirmDialog('Discard unsaved changes?', 'The model goes back to the last saved version. You can undo this.', 'Discard')) {
          S.undo.push(JSON.stringify(S.model));
          S.model = clone(S.baseline);
          afterChange();
        }
        return;
      case 'toggle-drawer':
        S.drawerOpen = !S.drawerOpen;
        localStorage.setItem('grm.drawer', S.drawerOpen ? 'open' : 'closed');
        return renderDrawer();
      case 'code-file':
        S.codeFile = key;
        return renderDrawer();
    }
    return;
  }

  const tab = elOf(e.target)?.closest('[data-tab]');
  if (tab) {
    S.drawerTab = tab.dataset.tab;
    S.drawerOpen = true;
    return renderDrawer();
  }

  if (elOf(e.target)?.closest('select, input, textarea, dialog')) return;
  const selEl = elOf(e.target)?.closest('[data-select]');
  if (selEl) {
    const type = selEl.dataset.select;
    const key = selEl.dataset.key;
    if ((e.ctrlKey || e.metaKey || e.shiftKey) && selEl.classList.contains('row')) {
      const set = S.picked[type];
      const k = type === 'member' ? lc(key) : key;
      set.has(k) ? set.delete(k) : set.add(k);
      return type === 'member' ? renderMembers() : renderRepos();
    }
    const same = S.sel && S.sel.type === type && lc(S.sel.key) === lc(key);
    S.sel = same ? null : { type, key };
    if (!same && S.drawerTab !== 'inspector' && S.drawerOpen) S.drawerTab = 'inspector';
    render();
    return focusHighlighted();
  }
  if (elOf(e.target)?.closest('.board') && (S.sel || S.picked.member.size || S.picked.repo.size)) {
    S.sel = null;
    S.picked.member.clear();
    S.picked.repo.clear();
    render();
  }
});

document.addEventListener('change', (e) => {
  const el = e.target;
  if (el.matches('select[data-action=set-perm]')) {
    const { team, key } = el.dataset;
    mutate((m) => { m.teams.find((t) => t.key === team).repos.find((g) => g.repo === key).permission = el.value; });
  } else if (el.id === 'showInherited') {
    S.showInherited = el.checked;
    renderTeams();
  } else if (el.id === 'compact') {
    S.compact = el.checked;
    renderTeams();
  } else if (el.dataset.group) {
    const type = el.dataset.group;
    S.groupHi[type] = el.checked;
    localStorage.setItem({ member: 'grm.groupMembers', repo: 'grm.groupRepos', team: 'grm.groupTeams' }[type], el.checked ? '1' : '0');
    if (type === 'member') renderMembers();
    else if (type === 'repo') renderRepos();
    else focusHighlighted();
  } else if (el.dataset.inactive) {
    const type = el.dataset.inactive;
    S.onlyInactive[type] = el.checked;
    localStorage.setItem(type === 'member' ? 'grm.inactiveMembers' : 'grm.inactiveRepos', el.checked ? '1' : '0');
    if (type === 'member') renderMembers(); else renderRepos();
  } else if (el.id === 'defaultPerm') {
    S.defaultPerm = el.value;
    localStorage.setItem('grm.defaultPerm', el.value);
  }
});

document.addEventListener('input', (e) => {
  const f = e.target.dataset?.filter;
  if (!f) return;
  S.filters[f] = e.target.value;
  if (f === 'member') renderMembers();
  else if (f === 'repo') renderRepos();
  else renderTeams();
});

// ================================================================ events: drag & drop

let hoverEl = null;
function setHover(el, ok) {
  if (hoverEl && hoverEl !== el) hoverEl.classList.remove('drop-ok', 'drop-bad');
  hoverEl = el;
  if (el) {
    el.classList.toggle('drop-ok', ok);
    el.classList.toggle('drop-bad', !ok);
  }
}

document.addEventListener('dragstart', (e) => {
  const el = elOf(e.target)?.closest('[data-drag]');
  if (!el) return;
  const type = el.dataset.drag;
  const key = el.dataset.key;
  let drag;
  if (type === 'member' || type === 'repo') {
    const set = S.picked[type];
    const k = type === 'member' ? lc(key) : key;
    const keys = set.has(k) && set.size > 1 ? [...set] : [k];
    drag = { type, keys };
    if (keys.length > 1) {
      const ghost = document.createElement('div');
      ghost.className = 'drag-ghost';
      ghost.textContent = `${keys.length} ${type === 'member' ? 'members' : 'repositories'}`;
      document.body.append(ghost);
      e.dataTransfer.setDragImage(ghost, 10, 10);
      setTimeout(() => ghost.remove(), 0);
    }
  } else if (type === 'team') {
    drag = { type, key };
  } else {
    drag = { type, key, team: el.dataset.team };
  }
  S.drag = drag;
  e.dataTransfer.effectAllowed = 'copyMove';
  e.dataTransfer.setData('text/plain', key);
  // Defer the class change so the browser snapshots the drag image first.
  dragFrame = requestAnimationFrame(() => document.body.classList.add('dragging', `drag-${type}`));
});

let dragFrame = 0;
/** Runs on dragend and on drop: a drop re-renders the board, detaching the source, so its dragend never reaches document. */
function endDrag() {
  cancelAnimationFrame(dragFrame);
  S.drag = null;
  setHover(null);
  for (const c of [...document.body.classList]) if (c === 'dragging' || c.startsWith('drag-')) document.body.classList.remove(c);
}
document.addEventListener('dragend', endDrag);

/** Returns true/false when the target accepts the drag, or null when it is not a target at all. */
function accepts(drag, target) {
  if (!drag || !target) return null;
  const kind = target.dataset.drop;
  if (kind === 'trash') return drag.type === 'membership' || drag.type === 'teamrepo' ? true : null;
  if (kind === 'root') return drag.type === 'team' ? !!teamOf(drag.key)?.parent : null;
  if (kind !== 'team') return null;
  const tk = target.dataset.key;
  const t = teamOf(tk);
  switch (drag.type) {
    case 'member': return drag.keys.some((l) => !t.members.some((m) => lc(m.login) === l));
    case 'repo': return drag.keys.some((r) => !t.repos.some((g) => g.repo === r));
    case 'membership': return drag.team !== tk;
    case 'teamrepo': return drag.team !== tk;
    case 'team': return drag.key !== tk && !descendants(drag.key).includes(tk) && teamOf(drag.key).parent !== tk;
  }
  return null;
}

document.addEventListener('dragover', (e) => {
  if (!S.drag) return;
  const target = elOf(e.target)?.closest('[data-drop]');
  const ok = accepts(S.drag, target);
  if (ok === null) return setHover(null);
  setHover(target, ok);
  if (ok) {
    e.preventDefault();
    const copy = e.ctrlKey || e.altKey || S.drag.type === 'member' || S.drag.type === 'repo';
    e.dataTransfer.dropEffect = copy ? 'copy' : 'move';
  }
});

document.addEventListener('dragleave', (e) => {
  if (hoverEl && !hoverEl.contains(e.relatedTarget)) setHover(null);
});

document.addEventListener('drop', (e) => {
  const drag = S.drag;
  const target = elOf(e.target)?.closest('[data-drop]');
  if (!drag || !accepts(drag, target)) return endDrag();
  e.preventDefault();
  endDrag();
  const copy = e.ctrlKey || e.altKey;
  const kind = target.dataset.drop;
  const tk = target.dataset.key;
  let msg = '';
  mutate((m) => {
    const T = m.teams.find((x) => x.key === tk);
    if (kind === 'trash') {
      const src = m.teams.find((x) => x.key === drag.team);
      if (drag.type === 'membership') {
        src.members = src.members.filter((x) => lc(x.login) !== lc(drag.key));
        msg = `Removed ${drag.key} from ${src.name}`;
      } else {
        src.repos = src.repos.filter((x) => x.repo !== drag.key);
        msg = `Revoked ${src.name}'s access to ${repoOf(drag.key)?.name}`;
      }
    } else if (kind === 'root') {
      m.teams.find((x) => x.key === drag.key).parent = null;
      msg = `${teamOf(drag.key).name} is now top-level`;
    } else if (drag.type === 'member') {
      const n = drag.keys.filter((l) => addMembership(T, l)).length;
      msg = `Added ${n} member${n === 1 ? '' : 's'} to ${T.name}`;
    } else if (drag.type === 'repo') {
      const n = drag.keys.filter((r) => addGrant(T, r, S.defaultPerm)).length;
      msg = `Granted ${T.name} ${PERM_LABEL[S.defaultPerm]} on ${n} repo${n === 1 ? '' : 's'}`;
    } else if (drag.type === 'membership') {
      const src = m.teams.find((x) => x.key === drag.team);
      const mem = src.members.find((x) => lc(x.login) === lc(drag.key));
      addMembership(T, mem.login, mem.role);
      if (!copy) src.members = src.members.filter((x) => x !== mem);
      msg = `${copy ? 'Copied' : 'Moved'} ${mem.login} to ${T.name}`;
    } else if (drag.type === 'teamrepo') {
      const src = m.teams.find((x) => x.key === drag.team);
      const g = src.repos.find((x) => x.repo === drag.key);
      const existing = T.repos.find((x) => x.repo === g.repo);
      if (existing) { if (rank(g.permission) > rank(existing.permission)) existing.permission = g.permission; }
      else addGrant(T, g.repo, g.permission);
      if (!copy) src.repos = src.repos.filter((x) => x !== g);
      msg = `${copy ? 'Copied' : 'Moved'} ${repoOf(g.repo)?.name} access to ${T.name}`;
    } else if (drag.type === 'team') {
      const child = m.teams.find((x) => x.key === drag.key);
      child.parent = tk;
      const changed = [child, T].filter((x) => x.privacy === 'secret');
      for (const x of changed) x.privacy = 'closed';
      S.collapsed.delete(tk);
      msg = `${child.name} is now under ${T.name}${changed.length ? ' (made visible: nested teams cannot be secret)' : ''}`;
    }
  });
  if (msg) toast(msg);
});

// ================================================================ keyboard & lifecycle

document.addEventListener('keydown', (e) => {
  if ($('#dlg').open) return;
  const inField = elOf(e.target)?.closest('input, textarea, select');
  const mod = e.ctrlKey || e.metaKey;
  if (mod && lc(e.key) === 's') {
    e.preventDefault();
    save();
  } else if (!inField && mod && lc(e.key) === 'z' && !e.shiftKey) {
    e.preventDefault();
    undo();
  } else if (!inField && mod && (lc(e.key) === 'y' || (lc(e.key) === 'z' && e.shiftKey))) {
    e.preventDefault();
    redo();
  } else if (e.key === 'Escape' && !inField) {
    S.sel = null;
    S.picked.member.clear();
    S.picked.repo.clear();
    render();
  }
});

// ---------------------------------------------------------------- grab-to-pan the team views
// Left-drag on any non-interactive part of the Teams panel scrolls it; middle-drag works anywhere.
// Draggable items (team headers, chips, avatars) keep their own drag and drop.
const PAN_IGNORE = '[draggable="true"], button, select, input, textarea, a, label';
let pan = null;
let suppressClick = false;

document.addEventListener('mousedown', (e) => {
  const el = elOf(e.target);
  const tree = el?.closest('#teamTree');
  if (!tree || (e.button !== 0 && e.button !== 1)) return;
  if (e.button === 0 && el.closest(PAN_IGNORE)) return;
  if (tree.scrollWidth <= tree.clientWidth && tree.scrollHeight <= tree.clientHeight) return;
  e.preventDefault(); // no text selection, no middle-click autoscroll
  pan = { tree, x: e.clientX, y: e.clientY, left: tree.scrollLeft, top: tree.scrollTop, moved: false };
});

window.addEventListener('mousemove', (e) => {
  if (!pan) return;
  const dx = e.clientX - pan.x;
  const dy = e.clientY - pan.y;
  if (!pan.moved && Math.hypot(dx, dy) < 4) return;
  if (!pan.moved) {
    pan.moved = true;
    pan.tree.classList.add('panning');
  }
  pan.tree.scrollLeft = pan.left - dx;
  pan.tree.scrollTop = pan.top - dy;
});

window.addEventListener('mouseup', () => {
  if (!pan) return;
  if (pan.moved) {
    pan.tree.classList.remove('panning');
    suppressClick = true; // the click that ends a pan must not select or clear anything
    setTimeout(() => { suppressClick = false; }, 0);
  }
  pan = null;
});

window.addEventListener('click', (e) => {
  if (!suppressClick) return;
  suppressClick = false;
  e.stopPropagation();
  e.preventDefault();
}, true);

// Ctrl + mouse wheel zooms the org chart.
document.addEventListener('wheel', (e) => {
  if (S.teamView !== 'chart' || !(e.ctrlKey || e.metaKey) || !elOf(e.target)?.closest('#teamTree')) return;
  e.preventDefault();
  setZoom(S.zoom * (e.deltaY < 0 ? 1.1 : 1 / 1.1));
}, { passive: false });

window.addEventListener('beforeunload', (e) => {
  if (S.model && isDirty()) e.preventDefault();
});

async function init() {
  for (const type of ['member', 'repo']) {
    $(`[data-inactive=${type}]`).checked = S.onlyInactive[type];
    $(`[data-group=${type}]`).checked = S.groupHi[type];
  }
  $('[data-group=team]').checked = S.groupHi.team;
  $('#defaultPerm').innerHTML = PERMS.map((p) => `<option value="${p}" ${p === S.defaultPerm ? 'selected' : ''}>${PERM_LABEL[p]}</option>`).join('');
  try {
    const [{ model }] = await Promise.all([api('/api/model'), refreshStatus()]);
    S.model = model;
    S.baseline = clone(model);
    render();
  } catch (e) {
    document.body.innerHTML = `<p style="padding:40px">Could not load: ${esc(e.message)}</p>`;
  }
}
init();
