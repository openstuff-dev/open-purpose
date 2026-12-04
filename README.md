# OpenPurpose

Shared, scoped context for people and coding agents.

OpenPurpose holds purpose, business logic, glossary, engineering guidelines and
learnings, in layers. An agent always gets the general rules first and the most
specific ones last:

| Level | Applies to | Example |
|---|---|---|
| Workspace | every organization in a workspace (only once there are several) | "Never log personal data" |
| Organization | every project in one company or division | "Amounts are integer øre, never floats" |
| Project | every repo and folder of one product | "The portal owns no business data" |
| Scope | one part of a project: some of its repositories, some folders, or both; or one kind of code across an organization or the workspace | "Every user action in the frontend must be undoable" (only the Angular repo, or only `frontend/**`) |

Agents read it over **MCP**; people curate it in an **Angular web UI**. When a
developer corrects an agent, the agent proposes a learning. It is filed under the
most specific scope that matches the code it was working on, and a person approves
it before any other agent sees it. A frontend rule never reaches backend code.

## Workspaces and organizations

One server hosts any number of **workspaces** (tenants), for example one per company
or client. Each workspace is isolated in the database with Postgres row-level
security: every request runs in a transaction that can only see its own workspace's
rows, so even a query that forgets its `WHERE` clause can't leak another workspace's
data.
In the database, the API and headers a workspace is still called a group
(`groups`, `/api/groups`, `X-OpenPurpose-Group`, `--group`), so integrations keep working.

Inside a workspace, **organizations** (say GitHub and Azure inside Microsoft) are
private to their members by default:

- A **workspace admin** creates organizations, decides which organizations may read
  which others, and manages everyone in the workspace.
- People with a **role in the workspace** read every organization; workspace editors edit
  workspace-wide rules and can promote any organization's learning to the whole workspace.
- People with a **role in an organization** (admin, editor, viewer) work there only.
  One person can have different roles in different organizations.
- **Agents** belong to exactly one organization. They read the workspace, their
  organization and organizations shared with it, and write only to their own
  organization and to workspace-wide content (subject to edit modes).
- **Links across organizations** use `[[org/project]]`, e.g. `[[payments/payment-gateway]]`.
  Someone who can't read the target sees its name only, never its content.
- **Glossaries layer.** `[[Customer]]` resolves to the project's glossary first,
  then the organization's, then the workspace's, so an organization can redefine a
  workspace-wide term.
- **Server admins** create workspaces, and can switch between them.

A small company simply has one organization. Its workspace stays out of sight (no
workspace page, menu or layer in the agent's context) until a workspace admin adds a
second organization under Settings › Organizations.

## What else is in it

- **Project identity from the git remote.** All Azure DevOps URL forms (HTTPS,
  SSH, `visualstudio.com`) map to the same key, `azure:{org}/{project}/{repo}`.
  A `.openpurpose.json` with `{"project": "org/slug"}` overrides it. Unknown
  repos make the agent ask the user and register the repo. One project can span
  many repos, and the same repo can belong to projects in different workspaces.
- **Scopes** match by repository, by path glob (`frontend/**`) or by stack tag
  (`angular`, `dotnet`). A project scope bound to repositories (say "Angular" for
  the web repo and ".NET" for the API repo) only applies inside them; its paths and
  stacks, if any, narrow it further. Unbound scopes work across a monorepo's folders. Tags are detected server-side from the manifest the agent sends
  (`package.json`, `*.csproj`, ...), so every agent tags code the same way.
- **Per-section edit modes.** Each section is **locked** (agents read only),
  **propose** (agent edits become proposals) or **open** (agents edit directly).
  Documents have a mode too, which decides whether agents may add sections.
  Agents can propose a missing document, with its first sections, for a person to approve.
- **Inbox**: every learning and proposed change in one sortable, filterable table.
  Opening a row shows who proposed it (person or agent), where it applies
  (organization › project › scope), the document and section, the file and
  repository the agent was in, the agent's account of what happened, and a diff.
  Reviewers can re-file a learning anywhere they have edit rights, edit it first,
  approve or reject, and move on with ↑/↓. Each change has its own link.
- **Reviews like a pull request.** Click a line number (shift-click for a range) to
  comment on those lines, optionally with a suggested replacement the author applies
  with one click. Reply, resolve, start a general thread, **request changes**, and
  compare any two revisions. The inbox shows whose move it is ("Waiting on author").
  Agents see the feedback at the top of `get_context`, read it with `get_review`
  (numbered lines), reply, apply suggestions and push a new revision, which hands
  the change back to the reviewers. Threads follow their lines across revisions and
  are marked outdated when the lines are gone.
- **Full history** per section, with author (person or agent), note and one-click restore.
- **Archive and move sections**: an archived section stays in its document, out of agents'
  context, until someone restores it; only archived sections can be deleted for good. A section
  can move to another document of its organization with its id and history. Agents propose both,
  as far as the edit modes allow.
- **Map** of projects and terms, clustered and coloured by organization, with a
  focus mode ("everything within two steps of Order Service"). Agents get the
  same graph: `get_context` lists related projects, and `get_related` returns
  their purpose.
- **Findings.** When an agent notices a real problem outside its task, it doesn't fix
  it and doesn't let it get lost: `report_finding` files the file, a one-line title, what's
  wrong and how to fix it under the most specific matching scope. If open findings look
  like the same problem, nothing is filed until the agent says it checked. On the
  **Findings** page people mark each one **To do**, **Ask me later** (optionally from a
  date) or **Dismissed**. `get_context` lists to-do and ask-me-later findings around the
  path an agent works in, so it doesn't report them again and asks before fixing one; ask
  an agent "anything you could fix here?" and it calls `list_findings`. An agent that fixes
  one calls `resolve_finding` with the commit or PR, and it's hidden until you turn on
  **Solved**. An agent that finds one isn't a real problem calls `dismiss_finding` with the
  reason once you agree; you can reopen it. An agent that got a detail of its own finding wrong (the commit, file or
  wording) corrects it with `update_finding` while it's still open. Findings stay out of the team's issue tracker; **Copy as issue** gives you
  Markdown for the rare one that belongs there.
- **API specs per project.** Attach a project's `swagger.json` / `openapi.yaml`
  (OpenAPI 3 or Swagger 2, JSON or YAML) from a link or as a file. Linked specs are
  fetched again in the background when agents read them and they're over an hour old.
  `get_context` lists the APIs of the project and of the projects it links to, and
  `get_api` returns the endpoints one line each, or one endpoint with its parameters,
  responses and every DTO it uses as TypeScript-like interfaces. The project's API
  tab shows exactly that text, endpoint by endpoint.
- **Websites** on every project and organization: links such as Staging or Production,
  with a label of your own, shown under the page header. Editors add them in place.
  `get_context` lists them too, so agents know where the code runs.
- **Project pages** split into tabs: Documents, Scopes, API, What agents see,
  Connections, Repositories and Settings, under a strip that shows where the
  project sits (workspace › organization › project › scopes).
- **Agent mode**, a switch in the top bar: the UI is replaced by a console that
  shows only what an agent in the chosen organization gets back from OpenPurpose.
  You ask like an agent would: `get_context` for a project or git remote, a path
  and stacks, then `get_related`, `get_api`, `read_section`, `search` and the list
  tools. Follow-up calls the output points to are one click away. Each answer is
  the real MCP tool's output, word for word. The server runs the tool as that
  agent, offers only read tools, and only lets a person look through an agent's
  eyes if they can already read everything that agent can.
- **Background on demand.** `get_context` sends the rules for the code at hand in full: the
  guidelines and learnings of the project and of the scopes that matched. Everything else
  (purpose, business logic, glossary, reference, and what applies to the whole organization or
  workspace) comes as its heading and first sentence, with the `read_section` call for the rest.
  An agent that passes `task` ("change the primary button colour") gets the five background
  sections that match it best in full too. `full: true` sends everything in full. Editors **pin**
  the few sections that must never be skipped ("never edit generated files"): those always go in
  full, and the context budget leaves them whole too.
- **Context budget.** Big rule sets don't flood an agent. When `get_context` would be
  larger than the budget (estimated as characters / 4), the most general sections are
  cut to their heading and first sentence: workspace first, then organization, project and
  scopes, with learnings and reference before purpose. Each shortened section says how
  much is left and which `read_section` call returns it, so the most specific rules
  always arrive in full. A workspace admin sets the budget for the whole workspace; while there
  is only one organization, its admin sets it there. Budgets are opt-in: until one is
  set, every matching section is sent in full.
- **What agents see** on every project: the exact merged context an agent gets
  for each part of the code, layer by layer. **Settings → Test a repository**
  does the same for any git remote, including ones OpenPurpose doesn't know yet.
- Personal and per-agent **tokens** with revocation, and Postgres full-text search.
- **Settings** for your account and personal tokens, light/dark theme, agent setup
  instructions, organizations, read access and context budgets, people and agents, export and import,
  and (for server admins) all workspaces.
- **Search** is ⌘K / Ctrl+K, anywhere: jump to a page or project, or search rules, terms and
  learnings. What belongs to the project (or organization) on screen comes first; Tab narrows the
  search to just that project or organization.

## Run it

```bash
cp .env.example .env        # set POSTGRES_PASSWORD and OPENPURPOSE_ORG_NAME
docker compose up -d --build
docker compose logs openpurpose | grep "Admin token"
```

Open http://localhost:8080 and sign in with the admin token. Then go to
**Settings → People and agents** and create a token for each person and each agent
(or, with [sign-in by email](#sign-up-and-sign-in), add people by their email).

To try it with example data (a workspace with two organizations, nine linked
services, learnings and pending proposals). This wipes the database:

```bash
docker compose exec openpurpose node dist/seed-demo.js --reset
```

### Published images

Instead of building it yourself, use the published image: replace `build: .` in
`docker-compose.yml` with `image: ghcr.io/openstuff-dev/open-purpose:latest`.
`:latest` is the newest release, `:0.3` follows patch releases of 0.3, `:0.3.0` stays put,
and `:edge` is the newest commit on master. To upgrade, back up first (migrations
only move forward), then `docker compose pull && docker compose up -d`. See
[CHANGELOG.md](CHANGELOG.md) for what changed.

To run it behind a Cloudflare Tunnel with Supabase and nightly backups, as
purpose.openstuff.app does, see [deploy/README.md](deploy/README.md).

### Upgrading from v0.1

Just start the new version. The migration moves everything into one workspace with
one organization (both named after your old organization), turns v0.1 admins
into workspace admins and server admins, and keeps editors, viewers and agents in
that organization.

### Backup, export and import

**Settings → Export and import** downloads the whole workspace or one organization as
one JSON file: every document and section, projects, repositories, scopes, API specs
and, if you choose, section history, proposals with their reviews, and the names and
roles of people and agents, and findings. Tokens are never exported. A workspace export is a complete
backup. The Markdown (.zip) format adds a readable `.md` file per document next to
the same JSON (`manifest.json`).

Importing shows a preview first, and then runs in one transaction. Each organization
in the file can be added as a new organization, merged into one that is already here,
or left out. A merge matches projects and scopes by slug (old slugs too), documents by
slug and sections by heading. New content is added. For changed sections you choose
whether they become proposals in the inbox (the default), are updated right away, or
stay as they are. Nothing is deleted unless you tick "Remove what's not in the file".
Server admins can also restore a file as a new workspace, with its workspace-wide content.
Imported people arrive disabled and without tokens.

For scheduled backups, run the export on the server:

```bash
docker compose exec openpurpose node dist/export-cli.js --group my-group --out /tmp/backup.json
# Options: --organization <slug>, --zip, --people, --no-history, --no-proposals, --no-api-specs, --no-findings
```

Without Docker, use `npm run -s export -w apps/server -- --group my-group --out backup.json`.
For a backup of the whole server, every workspace at once, use `pg_dump`.

### Without Docker

Requires Node 22.22.3+ (or 24.15+) and Postgres 14+. The repository is one npm
workspace, so a single install at the root covers the server, the web app and
the shared types:

```bash
npm ci
npx nx build web
DATABASE_URL=postgres://user:pass@localhost:5432/openpurpose npx nx dev server
```

The server serves the built UI from `apps/web/dist/web/browser`, the API under
`/api` and MCP at `/mcp`.

If the database user is a superuser (the Docker default) or has `BYPASSRLS`
(Supabase's `postgres` user), OpenPurpose creates an `openpurpose_app` role and
switches to it on every connection, because those users ignore row-level security.
If it can't switch, the server refuses to start and says why. With any other
owner, row-level security is forced on the owner instead. Either way works without
configuration.

On Supabase, use the **session pooler** connection string (port 5432 on
`pooler.supabase.com`). The transaction pooler (port 6543) shares connections
between clients, which breaks the per-connection role switch, and the direct
connection is IPv6 only unless you buy the IPv4 add-on.

| Variable | Default | |
|---|---|---|
| `DATABASE_URL` | `postgres://openpurpose:openpurpose@localhost:5432/openpurpose` | |
| `PORT` | `8080` | |
| `OPENPURPOSE_ORG_NAME` | `Our company` | first organization, created on first boot only |
| `OPENPURPOSE_GROUP_NAME` | the organization's name | the workspace around it; only shown once it has a second organization |
| `OPENPURPOSE_PUBLIC_URL` | `http://localhost:PORT` | shown in MCP setup snippets |
| `OPENPURPOSE_BOOTSTRAP_TOKEN` | random | first admin's token; otherwise printed once in the log |
| `OPENPURPOSE_API_FETCH` | `on` | `off` stops the server from fetching API spec URLs (uploads still work) |
| `OPENPURPOSE_API_FETCH_ALLOW` | empty | private network hosts the server may still fetch API specs from: names, addresses or ranges (`specs.internal,192.168.1.20,10.0.0.0/8`). See below |
| `OPENPURPOSE_API_REFRESH_MINUTES` | `60` | re-fetch linked API specs older than this when agents read them; `0` = only on demand |
| `OPENPURPOSE_API_MAX_MB` | `20` | largest API spec accepted |
| `OPENPURPOSE_IMPORT_MAX_MB` | `100` | largest export file accepted by an import |
| `OPENPURPOSE_TRUST_PROXY` | off | behind a reverse proxy: the proxy's addresses (`10.0.0.0/8,127.0.0.1`). `true` trusts anyone; see below |
| `OPENPURPOSE_AUTH_PROVIDER` | empty | `supabase` for sign-in by email link and GitHub; empty = access tokens only. See [Sign-up and sign-in](#sign-up-and-sign-in) |
| `OPENPURPOSE_SIGNUP` | `off` | `off`, `approval` or `open` |
| `OPENPURPOSE_SUPABASE_URL`, `OPENPURPOSE_SUPABASE_KEY` | empty | the Supabase project URL and its publishable key |
| `OPENPURPOSE_SITE_URL` | empty | your public website, linked from the sign-in page |
| `OPENPURPOSE_SECRET_KEY` | generated, kept in the database | encrypts saved connection secrets (OpenVersion's deploy token, OpenAnnounce's signing secret). Set it yourself so a database dump alone can't reveal them |
| `OPENPURPOSE_OPENVERSION_URL`, `OPENPURPOSE_OPENVERSION_PUBLIC_KEY` | empty | the OpenVersion this server connects to. Set here, it wins over the Integrations tab and shows read-only |
| `OPENPURPOSE_OPENVERSION_DEPLOY_TOKEN` | empty | with it, the server publishes its own version to OpenVersion on start, so open tabs learn about a new image with no CI step. An older image never rolls the live version back. Server only, never in browser code |
| `OPENPURPOSE_OPENANNOUNCE_URL`, `OPENPURPOSE_OPENANNOUNCE_PUBLIC_KEY`, `OPENPURPOSE_OPENANNOUNCE_SIGNING_SECRET` | empty | the OpenAnnounce this server connects to, same rules as above |
| `OPENPURPOSE_FETCH` | `public` | `private` lets the server call internal addresses for connections (such as an OpenVersion on your network) |
| `OPENPURPOSE_FETCH_ALLOW` | empty | with `private`: only these hosts (`versions.internal,10.0.0.0/8`). Empty means any |
| `OPENPURPOSE_SESSION_DAYS` | `30` | how long a browser stays signed in |

Migrations run automatically on start.

Behind a reverse proxy (nginx, Caddy, Traefik, a load balancer), set
`OPENPURPOSE_TRUST_PROXY` so the server sees each visitor's own address in
`X-Forwarded-For`. Sign-in links are limited to 20 per address every 15 minutes;
without this setting every visitor shares the proxy's address and that one limit.
Set it to the addresses your proxy connects from, such as `172.16.0.0/12` for a
Docker network. `true` trusts the header from anyone, so use it only when nothing
but the proxy can reach the server; the server warns about it at startup. Leave
it off when people reach the server directly: then anyone could fake the header.

Linked API specs are fetched by the server, so it must be able to reach those URLs.
Only editors can add a link, and only http(s) URLs without credentials are accepted.

**The server doesn't fetch specs from private network addresses**, so a spec link can't be
used to look around the network the server runs in. That covers `localhost`, `127.0.0.1`,
`10.x`, `172.16–31.x`, `192.168.x`, link-local addresses such as the cloud metadata
service `169.254.169.254`, IPv6 private and link-local addresses, and any host name that
resolves to one of them (Docker service names like `http://billing-api:8080` usually do).
Each redirect is checked again. Adding or refreshing such a link fails with "… is a
private network address".

If your specs live on your own network, list those hosts in
`OPENPURPOSE_API_FETCH_ALLOW`, comma separated: host names (`billing-api`), addresses
(`192.168.1.20`) or ranges (`10.0.0.0/8`). Allow as little as you can: anyone who can
edit a project can make the server fetch from what you list. Public URLs need no
setting. To stop fetching URLs altogether, set `OPENPURPOSE_API_FETCH=off` and upload
spec files instead.

### Sign-up and sign-in

Out of the box, people and agents sign in with access tokens. To let people sign
in with an email link or GitHub, and sign up on their own, connect a
[Supabase](https://supabase.com) project:

1. In Supabase, open **Authentication → Sign In / Providers**. Email is on by
   default. To offer GitHub, turn it on there and paste the client ID and secret of a
   GitHub OAuth app whose callback URL is `https://<project>.supabase.co/auth/v1/callback`.
2. Under **Authentication → URL Configuration**, add
   `<OPENPURPOSE_PUBLIC_URL>/api/auth/callback**` to the redirect URLs, e.g.
   `https://purpose.example.com/api/auth/callback**`. The `**` lets through the
   links sent to people an admin adds by email, which end in `?invite=…`.
3. Copy the project URL and the publishable key from **Project Settings → API Keys**, and set:

```bash
OPENPURPOSE_AUTH_PROVIDER=supabase
OPENPURPOSE_SUPABASE_URL=https://<project>.supabase.co
OPENPURPOSE_SUPABASE_KEY=sb_publishable_...
OPENPURPOSE_PUBLIC_URL=https://purpose.example.com   # required with a provider
OPENPURPOSE_SIGNUP=approval
```

`OPENPURPOSE_SIGNUP` decides what happens to someone who isn't known yet:

| Value | |
|---|---|
| `off` (default) | they can't get in. Only people who signed in this way before, or whom an admin added by email, can |
| `approval` | they wait until a server admin approves them under **Settings → Server**; approving gives them their own workspace |
| `open` | they get their own workspace right away |

To go from approval to open, change `OPENPURPOSE_SIGNUP` to `open` and restart.
People who are already waiting stay on the list until you approve them.

Admins add people by email under **Settings → People and agents**: pick
**Person**, fill in their email, and they get a role at once and a sign-in link by
email. Whichever way they sign in with that address (the link, another link, or
GitHub), they land in the same account. Someone who already has an account just
gets the new role. Leave **Allow new users to sign up** on in Supabase, even with
`OPENPURPOSE_SIGNUP=off`, so Supabase can send the first link.

Someone new gets Supabase's **Confirm signup** email. It can say who added them:
the server sets `invited_by`, `invited_to` and `invited_role` on the new Supabase
user, so in **Authentication → Emails** you can write, for example,
`{{ if .Data.invited_by }}{{ .Data.invited_by }} added you to {{ .Data.invited_to }}{{ else }}…{{ end }}`.
People Supabase already knows get the **Magic link** email instead, so word that one
for both cases. Supabase's own
email service sends only a few emails an hour; set up custom SMTP in Supabase
(**Authentication → Emails**) before adding many people.

Sign-in links work only in the browser that asked for them, except links sent to
people an admin added. Access tokens keep
working next to a provider, for people and for agents. Behind a reverse proxy, set
[`OPENPURPOSE_TRUST_PROXY`](#without-docker) too, so the limit on sign-in emails
counts each visitor on their own.

## Connect an agent

Create an agent in its organization under **Settings → People and agents**. The
UI shows the setup command (also under **Settings → Connect an agent**), e.g. for Claude Code:

```bash
claude mcp add --transport http openpurpose https://openpurpose.example.com/mcp \
  --header "Authorization: Bearer chr_..."
```

The token decides the workspace and organization, so there is nothing else to
configure. Any MCP client that supports streamable HTTP works (Cursor, VS Code,
Codex, ...). Personal tokens work over MCP too; if the person belongs to several
organizations, add `--header "X-OpenPurpose-Org: <org-slug>"` (and `X-OpenPurpose-Workspace`
if they belong to several workspaces).

Every tool schema an agent is offered costs it tokens. To offer fewer, add `?tools=` to the URL
(or send `X-OpenPurpose-Tools`): profiles and tool names, comma-separated. `read` gives only the
tools that read, and `read,propose_learning,report_finding` adds those two to it. Without it, the
agent gets every tool.

The server sends its workflow as MCP instructions, but agents follow it more
reliably when the repo says so too: copy [`agent/AGENTS.snippet.md`](agent/AGENTS.snippet.md)
into your repo's `AGENTS.md` or `CLAUDE.md`.

### First run

New to OpenPurpose? Ask your agent to "set up OpenPurpose in this repository". The server tells
agents about `list_skills` and `get_skill`, so it fetches the [`init-openpurpose`](agent/skills/init-openpurpose/SKILL.md)
skill itself: a guided first run that checks the connection, connects the repository to a
project, adds the snippet above, shows what an agent sees there, fills one gap (usually the
project purpose) and turns one rule you keep repeating into your first learning. Nothing to
install, and it is always the version that matches your server.

An empty **Organization purpose**? Ask your agent to "describe my organization". The
[`describe-organization`](agent/skills/describe-organization/SKILL.md) skill interviews you
(and reads your website if you give it a link), pushes back on vague answers and ends with a text
you paste into the organization's purpose.

To fill a project, ask your agent to "describe this project". The
[`describe-project`](agent/skills/describe-project/SKILL.md) skill maps the repository, shows you a
plan, and suggests a scope with its first rules for each part of the code that has rules of its
own. `list_scopes` shows which stacks the organization's projects share (agents report them with
every `get_context`), so it also suggests organization scopes for rules several projects follow.

Content drifts. Ask your agent to "tidy OpenPurpose for this project": the
[`tidy-context`](agent/skills/tidy-context/SKILL.md) skill compares the rules with the code, shows
you a plan, then archives duplicates and outdated rules, moves misfiled ones, corrects or retires
scopes and refreshes the project summary.

### MCP tools

| Tool | What it does |
|---|---|
| `get_context` | The rules for a repo + path + manifest, from workspace to scope, with document and section ids and modes. With `path: "."` or a setup task it lists the **gaps you can fill** (no purpose, no summary, no glossary, a folder with its own manifest and no scope, empty documents), each with the call that fills it; otherwise it only counts them |
| `propose_learning` | File a correction as a learning under the most specific matching scope (or `level`: project, organization, workspace) |
| `create_scope` | Suggest a scope for a part of the project (paths, stacks, one repository) or a kind of code across the organization; a person approves it, editors' tokens create it right away. Refused when a scope or pending proposal already covers the same path or stack, or when the agent's `matching_files` count says its paths match nothing |
| `update_scope`, `archive_scope` | Correct a scope's name, description, paths, stacks or repository, or retire it (it stops applying and its documents are disabled until a person restores it). Proposals for agents, direct for editors |
| `update_project` | Change a project's name, summary or websites. The summary follows the purpose's first sentence until someone sets it; `""` makes it follow again |
| `resolve_project`, `register_repository`, `create_project` | Find or register the project for a repo |
| `get_related` | Projects and terms linked to/from a project, with their purpose where readable |
| `search`, `read_section` | Full-text search, read one section with its version |
| `update_section`, `add_section` | Change content, subject to the section's or document's mode |
| `archive_section`, `move_section` | Archive an outdated or repeated section (agents stop getting it; a person can restore it), or move one to another document of the organization with its id and history. Subject to the section's and target document's modes |
| `propose_document` | Suggest a missing document (a glossary, the business logic, ...) with its first sections, reviewed as one text; a person approves it, editors' tokens create it right away |
| `list_projects`, `list_scopes`, `list_organizations` | Discovery. `list_scopes` also gives each scope's rule count and the scope proposals waiting for review |
| `list_skills`, `get_skill` | Guides the server offers agents, e.g. `init-openpurpose` for a guided first run: names and descriptions first, one skill's full text on request |
| `get_api` | Endpoints and DTOs from a project's OpenAPI/Swagger spec: all endpoints, one endpoint in detail, or one DTO |
| `list_my_proposals`, `get_review` | The agent's own proposals and the review feedback on one, with numbered lines |
| `reply_to_review`, `apply_suggestion`, `revise_proposal` | Answer a thread (and resolve it), accept a reviewer's suggestion, push a new revision |
| `report_finding`, `list_findings`, `update_finding`, `resolve_finding`, `dismiss_finding` | Record a problem found outside the task, list findings with their proposed fix, correct one you reported while it's open, mark one solved, dismiss one that isn't a real problem (with the reason) |

## Layout

```
apps/server/          Fastify + TypeScript 7 + pg. REST API, MCP endpoint, migrations, tests
apps/web/             Angular 22 + TypeScript 6 (standalone components, signals)
packages/contracts/   Types the server sends and the web reads, defined once (declarations only)
agent/                Instruction snippet, .openpurpose.json example and first-run skill for repos
```

The repository is an Nx workspace. The projects are `server`, `web` and `contracts`:
`npx nx build web`, `npx nx run-many -t typecheck`, `npx nx affected -t test`. The old
`npm run build`, `npm test`, `npm run typecheck` and `npm run lint` still work and run the
same targets for every project.

The colours, spacing and fonts come from `@openstuff-dev/tokens`, generated from the
`primaryColor` in `apps/web/tokens.config.json` (`npx nx tokens web`, run before every build).
Lint uses `@openstuff-dev/lint`; rules report errors and CI runs `lint` and `stylelint`,
so run `npm run lint` before you push.

Run the tests with a Postgres available at `TEST_DATABASE_URL`
(default `postgres://openpurpose:openpurpose@localhost:5432/openpurpose_test`; the test
wipes that database). They cover workspace isolation at the database level and the
upgrade from v0.1:

```bash
npm test
```

`npm run typecheck` checks the shared types, the server and the web app. `npm run lint` runs
ESLint and Stylelint.

To release, move the `Unreleased` entries in `CHANGELOG.md` under `## 0.3.0`, then:

```bash
npm version 0.3.0 --workspaces --include-workspace-root --no-git-tag-version
git commit -am "Released 0.3.0" && git tag v0.3.0 && git push origin master v0.3.0
```

The Release workflow runs CI first (every project, on a tag), refuses a tag that doesn't
match every `package.json` or has no CHANGELOG entry, starts the image against a fresh
Postgres, and only then pushes it. Pushes to master go through the same checks before `:edge`.

## Not in this version

- Sign-in through Entra ID / OIDC (Supabase is the only sign-in provider for now)
- Notifications when something lands in the inbox
- Importing edited Markdown (exports include a Markdown copy, but imports read only its `manifest.json`)
- Tracking which tasks agents are working on right now, and sending findings to issue trackers