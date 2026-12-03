# IDP GitHub Manager

A local web UI for managing GitHub organization **teams**, **members** and **repository access** with drag and drop. Every change is applied through the [GitHub Terraform provider](https://registry.terraform.io/providers/integrations/github/latest/docs) (`integrations/github`), so GitHub only changes when you plan and apply.

## Run it

Requirements: Node.js 20+, Terraform 1.7+, and a GitHub token with `admin:org` and `repo` scopes.

```sh
# token from the GitHub CLI (or set GITHUB_TOKEN instead)
gh auth login --scopes admin:org,repo

npm start
# open http://127.0.0.1:4300
```

There are no npm dependencies. The first run shows sample data so you can try the UI before connecting an organization.

## Using the board

| Column | What it holds |
|---|---|
| **Members** (left) | Organization members. Ctrl-click to select several, then drag them all at once. |
| **Teams** (centre) | The team hierarchy as nested cards, each showing its people and repository grants. |
| **Repositories** (right) | Repositories. Pick the default permission for drops at the top. |

Tick **Show inactive** under the Members or Repositories filter to list only members who aren't in any team, or repositories no team has access to. The count then shows how many are inactive out of the total. **Group highlighted** (on by default) moves the selected item, any Ctrl-click picks, and everything highlighted as related (direct first, then inherited) to the top of that list.

The **List / Tree** toggle at the top of the Teams column switches between two layouts:

- **List**: nested cards with every member and repository grant, permission dropdowns and inherited access.
- **Tree**: a top-down org chart, one row per top-level team. Each card shows member avatars (maintainers ringed in purple) and its repository grants, strongest first, each with a permission dropdown. Click **+N more** to list every grant on a card. When all of a team's children are leaf teams, they stack vertically to keep the tree narrow. Use **−/+**, **Fit** or Ctrl + mouse wheel to zoom.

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

1. **Import from GitHub** loads the organization's teams, direct team members, repositories and team grants. Imported items are marked so Terraform *adopts* them with `import` blocks instead of creating duplicates.
2. Edit on the board. The **Changes** tab lists every difference from the saved version.
3. **Save** writes `data/org.json` and regenerates the Terraform in `terraform/`.
4. **Plan** runs `terraform init` (first time) and `terraform plan -out=tfplan`. Output streams into the **Terraform** tab with a summary of imports, adds, changes and destroys.
5. **Apply** runs exactly the plan you reviewed. It is disabled when there are unsaved changes or the plan is stale.

### What gets managed

| Resource | When |
|---|---|
| `github_team` | Every team. Nesting uses `parent_team_id = github_team.<parent>.id`, so parents are created first. |
| `github_team_membership` | Every team member (direct membership only). |
| `github_team_repository` | Every team grant. |
| `github_membership` | Only members with **Manage organization membership** ticked. New ones get an invitation; removing one removes them from the org. Imported members are *not* managed by default. |
| `github_repository` | Only repositories with **Manage with Terraform** ticked. New repos are created; removed ones are **archived** (`archive_on_destroy = true`). Only name, description and visibility are managed; other settings are ignored. Imported repos are *not* managed by default. |

Resource names come from a stable key (the slug at import or creation time), so renaming a team or moving it to a new parent is an in-place update, not a destroy and recreate.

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
| `GITHUB_GRAPHQL_URL` | `https://api.github.com/graphql` | For GitHub Enterprise Server (also set `GITHUB_BASE_URL` for the provider) |

The server listens on localhost only and rejects state-changing requests that lack its custom header, so other websites cannot drive it.

## Tests

```sh
npm test
```

## Notes and limits

- Nested teams must be visible (`closed`). Nesting a secret team makes it visible, and the UI tells you when that happens.
- The import keeps only *direct* team members and drops repository grants a team only inherits from a parent, so Terraform manages explicit relationships only.
- Outside collaborators and custom repository roles are not modelled.
