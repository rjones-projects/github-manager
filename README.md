# IDP GitHub Manager

A local web UI for managing GitHub organization **teams**, **members** and **repository access** with drag and drop. Every change is applied through the [GitHub Terraform provider](https://registry.terraform.io/providers/integrations/github/latest/docs) (`integrations/github`), so GitHub only changes when you plan and apply.

## Run it

Requirements: Node.js 20+, Terraform 1.16.5+ (required by the module), and a GitHub token with `admin:org` and `repo` scopes.

```sh
# token from the GitHub CLI (or set GITHUB_TOKEN instead)
gh auth login --scopes admin:org,repo

npm start
# open http://127.0.0.1:4300
```

There are no npm dependencies. The first run shows sample data so you can try the UI before connecting an organization.

### With Docker

The image is based on `node:22-alpine` and includes Terraform and git.

```sh
docker build -t idp-github-manager .

export GITHUB_TOKEN=$(gh auth token)   # PowerShell: $env:GITHUB_TOKEN = gh auth token
docker run --rm -p 4300:4300 -e GITHUB_TOKEN -v idp-github-manager:/work idp-github-manager
# open http://localhost:4300
```

- **`/work` holds everything to keep:** the saved model (`/work/data/org.json`) and the Terraform folder with its local state (`/work/terraform`). Mount a volume or a host folder there, or the state is lost when the container is removed. To carry on from an existing local setup, mount a folder that contains your `data/org.json` as `data/` and your `terraform/` folder as `terraform/`.
- **The token is only read from `GITHUB_TOKEN`.** The image has no `gh` CLI. Git uses the same token to fetch the module, through a credential helper that reads the variable each time, so the token is never written to disk.
- **Build arguments:** `TERRAFORM_VERSION` (default `1.17.2`, at least `1.16.5`) and `NODE_VERSION` (default `22`). The Terraform download is checked against HashiCorp's published SHA-256 checksums.
- The container runs as the unprivileged `node` user and listens on all interfaces inside the container. Publish it as `-p 127.0.0.1:4300:4300` to keep it local to your machine.

## Using the board

| Column | What it holds |
|---|---|
| **Members** (left) | Organization members. Ctrl-click to select several, then drag them all at once. |
| **Teams** (centre) | The team hierarchy as nested cards, each showing its people and repository grants. |
| **Repositories** (right) | Repositories. Pick the default permission for drops at the top. |

Tick **Show inactive** under the Members or Repositories filter to list only members who aren't in any team, or repositories no team has access to. The count then shows how many are inactive out of the total. **Group highlighted** (on by default) moves the selected item, any Ctrl-click picks, and everything highlighted as related (direct first, then inherited) to the top of that list.

The **List / Tree** toggle at the top of the Teams column switches between two layouts:

- **List**: nested cards with every member and repository grant, permission dropdowns and inherited access.
- **Tree**: a top-down org chart, one row per top-level team. Each card shows member avatars (maintainers ringed in purple) and its repository grants, strongest first, each with a permission dropdown. Click **+N more** to list every grant on a card. When all of a team's children are leaf teams, they stack vertically to keep the tree narrow. Use **−/+**, **Fit** or Ctrl + mouse wheel to zoom. When the Teams column is narrow, the toolbar buttons show icons only; hover for their names.

Both views support the same drag and drop, and the app remembers which one you used last. With **Group highlighted** ticked in the Teams column (on by default), selecting something scrolls to centre the highlighted teams; the Tree view also zooms in or out so they fill the panel. To move around a large view, grab any empty area and drag it, or drag with the middle mouse button anywhere.

Drag and drop:

- **Member → team**: add to the team (as Member; click the role badge to make them Maintainer).
- **Repository → team**: grant the team access at the chosen default permission. Change it with the dropdown on the chip.
- **Team header → team**: nest the team under another. Drop on *"Drop a team here to make it top-level"* to un-nest.
- **Chip → another team**: move the membership or grant. Hold **Ctrl** (or Alt) to copy.
- **Chip → red bin**: remove.

Click anything to see its relationships. The other columns highlight what is connected (solid = direct, dashed = inherited through team nesting), and the **Inspector** at the bottom lists:

- a member's teams and **effective repository access** (including access inherited from parent teams),
- a team's people (including members of child teams) and the repositories it can reach,
- a repository's teams and every member who can reach it, with permission level.

Ctrl+Z / Ctrl+Y undo and redo; Ctrl+S saves; Esc clears the selection.

## From UI to GitHub

1. **Import from GitHub** loads the organization's teams, direct team members, repositories (with their current settings) and team grants. Imported items are marked so Terraform *adopts* them with `import` blocks instead of creating duplicates.
2. Edit on the board. The **Changes** tab lists every difference from the saved version.
3. **Save** writes `data/org.json` and regenerates the Terraform in `terraform/`.
4. **Plan** runs `terraform init` and `terraform plan -out=tfplan`. Output streams into the **Terraform** tab with a summary of imports, adds, changes and destroys.
5. **Apply** runs exactly the plan you reviewed. It is disabled when there are unsaved changes or the plan is stale.

### What gets managed

Teams, team members, repositories and team access all go through one call to the [`github_repository` module](https://github.com/VFGROUP-NSE-NDPE/dne-pe-terraform-modules/tree/main/terraform/github/github_repository) from `dne-pe-terraform-modules`. The call is named `module.github_repository`, which is what the module's OPA policy expects.

| Module input | Comes from |
|---|---|
| `teams` | Every team: name, description, visibility, parent, maintainers and members. The module manages members authoritatively per team. |
| `spec` | Every repository that is not archived: name, description, visibility, default branch, topics, merge options, vulnerability alerts, the team grants, and whether the module's default-branch ruleset is on. |

- **Adopted repositories keep their settings.** Import reads each repository's settings from GitHub and passes them to the module, so adopting it changes nothing. The module's ruleset stays off unless the repository already has a ruleset called `default-branch-protection`. New repositories get the module's defaults, with the ruleset on.
- **Names are locked for teams and repositories that exist on GitHub.** The module identifies them by name, so renaming one here would delete and recreate it, and for a repository that means archiving it. Rename on GitHub, then import again.
- **Removing a repository archives it** on GitHub (the module sets `archive_on_destroy`).
- **Archived repositories are left out**, because GitHub does not allow changes to them.
- **Organization membership** is not part of the module. Members with **Manage organization membership** ticked get a `github_membership` resource outside the module; new ones get an invitation, and removing one removes them from the org.

### Files

```
data/org.json                 the saved model (source of truth for Terraform)
terraform/providers.tf        written once, then yours to edit (add a remote backend here)
terraform/generated_*.tf      regenerated on every save. Do not edit.
```

Put any extra hand-written Terraform in other `.tf` files in `terraform/`; they are left alone.

**State:** by default Terraform keeps state locally in `terraform/terraform.tfstate`. For a real organization, configure a remote backend in `providers.tf` so state is shared and locked.

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `GITHUB_TOKEN` | `gh auth token` | Token used for import and passed to Terraform |
| `PORT` / `HOST` | `4300` / `127.0.0.1` | Where the UI listens |
| `TF_DIR` | `./terraform` | Terraform working directory |
| `DATA_DIR` | `./data` | Folder for the saved model (`org.json`) |
| `TF_MODULE_SOURCE` | `git::https://github.com/VFGROUP-NSE-NDPE/dne-pe-terraform-modules.git//terraform/github/github_repository?ref=main` | Where to load the `github_repository` module from. A local path is relative to `TF_DIR`, e.g. `../../dne-pe-terraform-modules/terraform/github/github_repository`. |
| `GITHUB_GRAPHQL_URL` | `https://api.github.com/graphql` | For GitHub Enterprise Server (also set `GITHUB_BASE_URL` for the provider) |

The server listens on localhost only and rejects state-changing requests that lack its custom header, so other websites cannot drive it.

## Tests

```sh
npm test            # all tests
npm run coverage    # same, and fails unless server.js and lib/ have 100% line, branch and function coverage
```

The server tests run against temporary folders and a fake `terraform` ([test/fixtures/fake-terraform.mjs](test/fixtures/fake-terraform.mjs)), and the importer tests stub the GitHub API, so the tests never touch `data/`, `terraform/` or GitHub. The browser code in `public/` is not covered by these tests.

## Notes and limits

- Nested teams must be visible (`closed`). Nesting a secret team makes it visible, and the UI tells you when that happens.
- The import keeps only *direct* team members and drops repository grants a team only inherits from a parent, so Terraform manages explicit relationships only.
- Outside collaborators (the module's per-repository `members`), CODEOWNERS and custom repository roles are not modelled.
- The module has no inputs for a repository's homepage URL or "always suggest updating pull request branches", so Terraform clears those on adopted repositories.
- A new team nested under another new team can fail on the first apply, because the module does not order team creation by parent. Apply again, or create the parent first.
