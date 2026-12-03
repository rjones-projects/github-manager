// Reads an organization's members, repositories and teams from the GitHub GraphQL API
// and turns them into the app's model (with `imported` flags so Terraform adopts them).

const GRAPHQL_URL = process.env.GITHUB_GRAPHQL_URL || 'https://api.github.com/graphql';

const PERM_MAP = { READ: 'pull', TRIAGE: 'triage', WRITE: 'push', MAINTAIN: 'maintain', ADMIN: 'admin' };
const PERMS = ['pull', 'triage', 'push', 'maintain', 'admin'];

async function gql(token, query, variables) {
  const res = await fetch(GRAPHQL_URL, {
    method: 'POST',
    headers: {
      Authorization: `bearer ${token}`,
      'Content-Type': 'application/json',
      'User-Agent': 'idp-github-manager',
    },
    body: JSON.stringify({ query, variables }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.errors) {
    const msg = body.errors?.map((e) => e.message).join('; ') || body.message || res.statusText;
    throw new Error(`GitHub API: ${msg}`);
  }
  return body.data;
}

async function paginate(token, query, vars, pick) {
  const out = [];
  let cursor = null;
  for (;;) {
    const data = await gql(token, query, { ...vars, cursor });
    const conn = pick(data);
    if (!conn) throw new Error(`Organization "${vars.org}" not found or not accessible with this token.`);
    out.push(...(conn.edges || conn.nodes));
    if (!conn.pageInfo.hasNextPage) return out;
    cursor = conn.pageInfo.endCursor;
  }
}

const Q_MEMBERS = `query($org:String!,$cursor:String){organization(login:$org){membersWithRole(first:100,after:$cursor){
  pageInfo{hasNextPage endCursor} edges{role node{login name avatarUrl}}}}}`;

const Q_REPOS = `query($org:String!,$cursor:String){organization(login:$org){repositories(first:50,after:$cursor){
  pageInfo{hasNextPage endCursor} nodes{name description visibility isArchived
    defaultBranchRef{name} hasIssuesEnabled hasProjectsEnabled hasWikiEnabled
    mergeCommitAllowed squashMergeAllowed rebaseMergeAllowed autoMergeAllowed deleteBranchOnMerge
    hasVulnerabilityAlertsEnabled repositoryTopics(first:50){nodes{topic{name}}}
    rulesets(first:50){nodes{databaseId name target}}}}}}`;

// Name of the default-branch ruleset the github_repository Terraform module manages.
export const MODULE_RULESET_NAME = 'default-branch-protection';

const Q_TEAMS = `query($org:String!,$cursor:String){organization(login:$org){teams(first:25,after:$cursor){
  pageInfo{hasNextPage endCursor}
  nodes{databaseId slug name description privacy parentTeam{slug}
    members(first:100,membership:IMMEDIATE){pageInfo{hasNextPage endCursor} edges{role node{login name avatarUrl}}}
    repositories(first:100){pageInfo{hasNextPage endCursor} edges{permission node{name}}}}}}}`;

const Q_TEAM_MEMBERS = `query($org:String!,$slug:String!,$cursor:String){organization(login:$org){team(slug:$slug){
  members(first:100,after:$cursor,membership:IMMEDIATE){pageInfo{hasNextPage endCursor} edges{role node{login name avatarUrl}}}}}}`;

const Q_TEAM_REPOS = `query($org:String!,$slug:String!,$cursor:String){organization(login:$org){team(slug:$slug){
  repositories(first:100,after:$cursor){pageInfo{hasNextPage endCursor} edges{permission node{name}}}}}}`;

export async function importFromGitHub(token, org) {
  const [memberEdges, repoNodes, teamNodes] = await Promise.all([
    paginate(token, Q_MEMBERS, { org }, (d) => d.organization?.membersWithRole),
    paginate(token, Q_REPOS, { org }, (d) => d.organization?.repositories),
    paginate(token, Q_TEAMS, { org }, (d) => d.organization?.teams),
  ]);

  const members = new Map();
  const addMember = (node, role = 'MEMBER') => {
    const l = node.login.toLowerCase();
    if (!members.has(l)) {
      members.set(l, {
        login: node.login,
        name: node.name || '',
        avatar: node.avatarUrl || '',
        orgRole: role === 'ADMIN' ? 'admin' : 'member',
        managed: false,
        imported: true,
      });
    }
  };
  for (const e of memberEdges) addMember(e.node, e.role);

  const repos = repoNodes.map((r) => {
    // The module's ruleset is only switched on for repositories that already have it, so
    // adopting an existing repository never adds branch protection by surprise.
    const ruleset = (r.rulesets?.nodes || []).find((x) => x.name === MODULE_RULESET_NAME && x.target === 'BRANCH');
    return {
      key: r.name,
      name: r.name,
      description: r.description || '',
      visibility: (r.visibility || 'PRIVATE').toLowerCase(),
      managed: true,
      imported: true,
      archived: !!r.isArchived,
      // Current settings, passed to the module so adopting the repository changes nothing.
      settings: {
        defaultBranch: r.defaultBranchRef?.name || 'main',
        hasIssues: !!r.hasIssuesEnabled,
        hasProjects: !!r.hasProjectsEnabled,
        hasWiki: !!r.hasWikiEnabled,
        allowMergeCommit: !!r.mergeCommitAllowed,
        allowSquashMerge: !!r.squashMergeAllowed,
        allowRebaseMerge: !!r.rebaseMergeAllowed,
        allowAutoMerge: !!r.autoMergeAllowed,
        deleteBranchOnMerge: !!r.deleteBranchOnMerge,
        vulnerabilityAlerts: !!r.hasVulnerabilityAlertsEnabled,
        topics: (r.repositoryTopics?.nodes || []).map((n) => n.topic.name),
        ruleset: !!ruleset,
        rulesetId: ruleset ? String(ruleset.databaseId) : null,
      },
    };
  });
  const repoNames = new Set(repos.map((r) => r.name));

  const teams = [];
  for (const n of teamNodes) {
    let memberList = n.members.edges;
    if (n.members.pageInfo.hasNextPage) {
      memberList = await paginate(token, Q_TEAM_MEMBERS, { org, slug: n.slug }, (d) => d.organization?.team?.members);
    }
    let repoList = n.repositories.edges;
    if (n.repositories.pageInfo.hasNextPage) {
      repoList = await paginate(token, Q_TEAM_REPOS, { org, slug: n.slug }, (d) => d.organization?.team?.repositories);
    }
    for (const e of memberList) addMember(e.node);
    teams.push({
      key: n.slug,
      id: String(n.databaseId),
      slug: n.slug,
      name: n.name,
      description: n.description || '',
      privacy: n.privacy === 'SECRET' ? 'secret' : 'closed',
      parent: n.parentTeam?.slug || null,
      imported: true,
      members: memberList.map((e) => ({
        login: e.node.login,
        role: e.role === 'MAINTAINER' ? 'maintainer' : 'member',
        imported: true,
      })),
      repos: repoList
        .filter((e) => repoNames.has(e.node.name))
        .map((e) => ({ repo: e.node.name, permission: PERM_MAP[e.permission] || 'pull', imported: true })),
    });
  }

  // A team's repository list can include access inherited from its parent teams. Drop grants
  // that an ancestor already gives at the same or a higher level so only explicit grants remain.
  const byKey = new Map(teams.map((t) => [t.key, t]));
  let skippedInherited = 0;
  for (const t of teams) {
    const inherited = new Map();
    for (let p = byKey.get(t.parent); p; p = byKey.get(p.parent)) {
      for (const g of p.repos) {
        const cur = inherited.get(g.repo);
        if (!cur || PERMS.indexOf(g.permission) > PERMS.indexOf(cur)) inherited.set(g.repo, g.permission);
      }
    }
    const before = t.repos.length;
    t.repos = t.repos.filter((g) => {
      const inh = inherited.get(g.repo);
      return !inh || PERMS.indexOf(g.permission) > PERMS.indexOf(inh);
    });
    skippedInherited += before - t.repos.length;
  }

  const model = {
    version: 1,
    settings: { owner: org },
    members: [...members.values()].sort((a, b) => a.login.localeCompare(b.login)),
    repos: repos.sort((a, b) => a.name.localeCompare(b.name)),
    teams,
  };
  return {
    model,
    summary: {
      members: model.members.length,
      repos: model.repos.length,
      teams: teams.length,
      memberships: teams.reduce((n, t) => n + t.members.length, 0),
      grants: teams.reduce((n, t) => n + t.repos.length, 0),
      skippedInherited,
    },
  };
}
