// Data model shared by the server, the importer and the Terraform generator.
//
// {
//   settings: { owner },
//   members: [{ login, name, avatar, orgRole: member|admin, managed, imported }],
//   repos:   [{ key, name, description, visibility, managed, imported, archived,
//              settings: { defaultBranch, hasIssues, ..., topics, ruleset, rulesetId } | null }],
//              (settings are read from GitHub on import; null means "use the module defaults")
//   teams:   [{ key, id, slug, name, description, privacy: closed|secret, parent: teamKey|null, imported,
//              members: [{ login, role: member|maintainer, imported }],
//              repos:   [{ repo: repoKey, permission, imported }] }]
// }
//
// `key` is a stable internal identifier used for Terraform resource addresses, so renaming a
// team or repo never forces Terraform to destroy and recreate it.

export const PERMS = ['pull', 'triage', 'push', 'maintain', 'admin'];
export const PRIVACY = ['closed', 'secret'];
export const VISIBILITY = ['private', 'internal', 'public'];
export const ORG_ROLES = ['member', 'admin'];
export const TEAM_ROLES = ['member', 'maintainer'];

// Enterprise managed users have an underscore suffix, e.g. "jane-doe_acme".
const LOGIN_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,99}$/;
const REPO_RE = /^[A-Za-z0-9._-]{1,100}$/;
const KEY_RE = /^[A-Za-z0-9._-]{1,100}$/;
const OWNER_RE = /^[A-Za-z0-9-]{1,39}$/;

const str = (v) => (v === undefined || v === null ? '' : String(v));

const REPO_FLAGS = [
  'hasIssues', 'hasProjects', 'hasWiki', 'allowMergeCommit', 'allowSquashMerge', 'allowRebaseMerge',
  'allowAutoMerge', 'deleteBranchOnMerge', 'vulnerabilityAlerts',
];

function normalizeRepoSettings(x) {
  if (!x || typeof x !== 'object') return null;
  const out = {};
  if (x.defaultBranch) out.defaultBranch = str(x.defaultBranch).trim();
  for (const f of REPO_FLAGS) if (x[f] !== undefined) out[f] = !!x[f];
  if (Array.isArray(x.topics)) out.topics = x.topics.map((t) => str(t).trim().toLowerCase()).filter(Boolean);
  if (x.ruleset !== undefined) out.ruleset = !!x.ruleset;
  out.rulesetId = x.rulesetId ? str(x.rulesetId) : null;
  return out;
}

export function normalizeModel(m = {}) {
  return {
    version: 1,
    settings: { owner: str(m.settings?.owner).trim() },
    members: (m.members || []).map((x) => ({
      login: str(x.login).trim(),
      name: str(x.name),
      avatar: str(x.avatar),
      orgRole: str(x.orgRole) || 'member',
      managed: !!x.managed,
      imported: !!x.imported,
    })),
    repos: (m.repos || []).map((r) => ({
      key: str(r.key || r.name).trim(),
      name: str(r.name).trim(),
      description: str(r.description),
      visibility: str(r.visibility) || 'private',
      managed: !!r.managed,
      imported: !!r.imported,
      archived: !!r.archived,
      settings: normalizeRepoSettings(r.settings),
    })),
    teams: (m.teams || []).map((t) => ({
      key: str(t.key).trim(),
      id: t.id ? str(t.id) : null,
      slug: str(t.slug),
      name: str(t.name).trim(),
      description: str(t.description),
      privacy: str(t.privacy) || 'closed',
      parent: t.parent ? str(t.parent) : null,
      imported: !!t.imported,
      members: (t.members || []).map((x) => ({
        login: str(x.login).trim(),
        role: str(x.role) || 'member',
        imported: !!x.imported,
      })),
      repos: (t.repos || []).map((g) => ({
        repo: str(g.repo),
        permission: str(g.permission) || 'pull',
        imported: !!g.imported,
      })),
    })),
  };
}

/** Returns a list of human-readable problems; empty when the model is valid. */
export function validateModel(m) {
  const errors = [];
  const owner = m.settings.owner;
  if (owner && !OWNER_RE.test(owner)) errors.push(`Organization "${owner}" is not a valid GitHub login.`);

  const memberSet = new Set();
  for (const x of m.members) {
    if (!LOGIN_RE.test(x.login)) errors.push(`Member login "${x.login}" is not a valid GitHub login.`);
    const l = x.login.toLowerCase();
    if (memberSet.has(l)) errors.push(`Member "${x.login}" is listed twice.`);
    memberSet.add(l);
    if (!ORG_ROLES.includes(x.orgRole)) errors.push(`Member "${x.login}" has invalid org role "${x.orgRole}".`);
  }

  const repoKeys = new Set();
  const repoNames = new Set();
  for (const r of m.repos) {
    if (!KEY_RE.test(r.key)) errors.push(`Repository key "${r.key}" is invalid.`);
    if (repoKeys.has(r.key)) errors.push(`Repository key "${r.key}" is used twice.`);
    repoKeys.add(r.key);
    if (!REPO_RE.test(r.name)) errors.push(`Repository name "${r.name}" is invalid (letters, digits, . _ - only).`);
    const n = r.name.toLowerCase();
    if (repoNames.has(n)) errors.push(`Repository "${r.name}" is listed twice.`);
    repoNames.add(n);
    if (!VISIBILITY.includes(r.visibility)) errors.push(`Repository "${r.name}" has invalid visibility "${r.visibility}".`);
    // Without the settings read from GitHub, the module would apply its defaults to an existing
    // repository (merge options, rulesets and so on), so require a fresh import.
    if (r.imported && !r.archived && !r.settings) {
      errors.push(`Repository "${r.name}" has no settings from GitHub yet. Click "Import from GitHub" to read them before saving.`);
    }
    const branch = r.settings?.defaultBranch;
    if (branch !== undefined && !/^[A-Za-z0-9._/-]{1,250}$/.test(branch)) errors.push(`Repository "${r.name}" has an invalid default branch "${branch}".`);
    for (const t of r.settings?.topics || []) {
      if (!/^[a-z0-9][a-z0-9-]{0,49}$/.test(t)) errors.push(`Repository "${r.name}" has an invalid topic "${t}".`);
    }
  }

  const teams = new Map();
  const teamNames = new Set();
  for (const t of m.teams) {
    if (!KEY_RE.test(t.key)) errors.push(`Team key "${t.key}" is invalid.`);
    if (teams.has(t.key)) errors.push(`Team key "${t.key}" is used twice.`);
    teams.set(t.key, t);
    if (!t.name) errors.push(`Team "${t.key}" has no name.`);
    const n = t.name.toLowerCase();
    if (teamNames.has(n)) errors.push(`Team name "${t.name}" is used twice.`);
    teamNames.add(n);
    if (!PRIVACY.includes(t.privacy)) errors.push(`Team "${t.name}" has invalid privacy "${t.privacy}".`);
  }

  const hasChildren = new Set(m.teams.filter((t) => t.parent).map((t) => t.parent));
  for (const t of m.teams) {
    if (t.parent && !teams.has(t.parent)) errors.push(`Team "${t.name}" has unknown parent "${t.parent}".`);
    if (t.privacy === 'secret' && (t.parent || hasChildren.has(t.key))) {
      errors.push(`Team "${t.name}" is secret but nested. GitHub only allows nesting of closed (visible) teams.`);
    }
    // cycle check
    const seen = new Set([t.key]);
    let p = t.parent;
    while (p && teams.has(p)) {
      if (seen.has(p)) {
        errors.push(`Team "${t.name}" is part of a parent cycle.`);
        break;
      }
      seen.add(p);
      p = teams.get(p).parent;
    }

    const tm = new Set();
    for (const x of t.members) {
      const l = x.login.toLowerCase();
      if (!memberSet.has(l)) errors.push(`Team "${t.name}" references unknown member "${x.login}".`);
      if (tm.has(l)) errors.push(`Member "${x.login}" is in team "${t.name}" twice.`);
      tm.add(l);
      if (!TEAM_ROLES.includes(x.role)) errors.push(`Member "${x.login}" in "${t.name}" has invalid role "${x.role}".`);
    }
    const tr = new Set();
    for (const g of t.repos) {
      if (!repoKeys.has(g.repo)) errors.push(`Team "${t.name}" references unknown repository "${g.repo}".`);
      if (tr.has(g.repo)) errors.push(`Repository "${g.repo}" is granted to "${t.name}" twice.`);
      tr.add(g.repo);
      if (!PERMS.includes(g.permission)) errors.push(`Team "${t.name}" has invalid permission "${g.permission}" on "${g.repo}".`);
    }
  }
  return errors;
}
