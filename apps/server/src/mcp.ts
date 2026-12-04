import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Access } from './auth.js';
import type { ApiSpecConfig } from './config.js';
import type { Pool, Queryable } from './db.js';
import { withScope } from './db.js';
import { AppError } from './errors.js';
import {
  getSection,
  listSections,
  documentsAt,
  searchSections,
  SCOPE_COLS,
  SCOPE_SECTIONS_SQL,
} from './service/content.js';
import { findApi, loadApi, refreshStale, renderApiText } from './service/apis.js';
import { recordRequest, type Track } from './service/activity.js';
import { buildContext, resolveTarget } from './service/context.js';
import { relatedTo } from './service/graph.js';
import { getSkill, listSkills } from './service/skills.js';
import { recordStacks, stacksOfOrganization } from './service/stacks.js';
import { tryParseRemote } from './domain/remote.js';
import {
  addRepository,
  createProject,
  getProject,
  listProjects,
  listRepositories,
  resolveProject,
} from './service/projects.js';
import {
  addSection,
  archiveSection,
  editSection,
  moveSection,
  getProposalDetail,
  listProposals,
  documentSections,
  proposeDocument,
  proposeLearning,
  proposeScope,
  changeProject,
  changeScope,
  proposeArchiveScope,
} from './service/proposals.js';
import { scopeOverlaps, type ScopeOverlap } from './domain/scopes.js';
import { websites as websitesSchema } from './domain/websites.js';
import {
  folderOf,
  getFindingByRef,
  listFindings,
  reportFinding,
  setFindingStatus,
  updateFinding,
  FINDING_STATUSES,
  OPEN_FINDING_STATUSES,
  type Finding,
} from './service/findings.js';
import {
  addComment,
  applySuggestion,
  getReview,
  renderReviewForAgent,
  reviseProposal,
  setResolved,
  waitingOn,
} from './service/review.js';
import {
  PROPOSABLE_DOC_KINDS,
  type DocumentSpec,
  type Level,
  type Scope,
} from './service/types.js';

/** Said after a write an admin let the agent skip review for. */
const AUTO_APPROVED =
  'An admin lets you skip review, so it reaches other agents now.';

export const SERVER_INSTRUCTIONS = `OpenPurpose holds your organization's shared context: purpose, glossary, business logic,
guidelines and learnings, layered from the organization to the project to the part of the code you are in.

1. Before a task in a repository, call get_context with remote_url (\`git remote get-url origin\`),
   project from .openpurpose.json if it exists, path, task (one line) and the nearest manifest (its path
   and dependency names). Follow it: specific rules win. It also says what to do next (no project yet,
   gaps you can fill, review feedback waiting on you).
2. To set up OpenPurpose, describe a project or its scopes, or tidy what is there, read the guide first:
   get_skill with "init-openpurpose", "describe-project", "describe-organization" or "tidy-context".
3. When the user corrects you in a way that should hold next time, call propose_learning: one rule,
   stated positively, with the reason.
4. Never work around a locked section. Agent edits to "propose" content become proposals a person reviews.
5. Report a real problem outside your task with report_finding instead of fixing it.
6. Use get_api for endpoints and DTOs, get_related for [[linked]] projects; link projects and terms
   with [[...]] when you write.
After each change, tell the user in one line what you did.`;

const manifestSchema = z.object({
  path: z
    .string()
    .describe('Repo-relative path, e.g. "frontend/package.json" or "src/Api/Api.csproj"'),
  dependencies: z
    .array(z.string())
    .optional()
    .describe('Package names it depends on, without versions; for *.csproj also its Sdk'),
  content: z.string().optional().describe('Full file, only if you cannot list dependencies'),
});

const locate = {
  project: z
    .string()
    .optional()
    .describe(
      'Project slug, or "org/slug" for another organization, e.g. from .openpurpose.json (an older .agentcontext.json means the same: rename it). Takes precedence over remote_url.',
    ),
  remote_url: z
    .string()
    .optional()
    .describe(
      'Output of `git remote get-url origin`. Send it even with project: scopes can be bound to one repository.',
    ),
  path: z
    .string()
    .optional()
    .describe('Repo-relative path of the file or folder you are working on'),
  stacks: z
    .array(z.string())
    .optional()
    .describe('The stacks get_context returned for this path. Send these instead of manifests.'),
  manifests: z
    .array(manifestSchema)
    .optional()
    .describe(
      'The manifest nearest to the path (package.json, *.csproj, go.mod, ...), when you have no stacks yet',
    ),
};

// The MCP SDK's result type has an index signature, so this one needs it too.
interface ToolResult {
  [key: string]: unknown;
  content: { type: 'text'; text: string }[];
  isError?: boolean;
}

const text = (t: string): ToolResult => ({ content: [{ type: 'text', text: t }] });
// Compact: indentation would add a fifth or more to every reply's tokens.
const json = (v: unknown): ToolResult => text(JSON.stringify(v));

/**
 * How every write tool ends: what happened, what to tell the user, and the call that comes next.
 * Agents follow these lines, so each write gives them the same three things.
 */
const reply = (outcome: string, o: { tell?: string; next?: string } = {}): ToolResult =>
  text(
    [outcome, o.tell && `Tell the user in one line ${o.tell}.`, o.next && `Next: ${o.next}`]
      .filter(Boolean)
      .join(' '),
  );
const PROPOSED_TELL = 'that you proposed it and that they can approve it in the OpenPurpose Inbox';

/**
 * Tools that change something; the activity overview counts them as writes, every other tool as a
 * read.
 */
const WRITE_TOOLS = [
  'update_section',
  'add_section',
  'archive_section',
  'move_section',
  'propose_document',
  'propose_learning',
  'reply_to_review',
  'revise_proposal',
  'apply_suggestion',
  'register_repository',
  'create_project',
  'create_scope',
  'update_scope',
  'archive_scope',
  'update_project',
  'report_finding',
  'update_finding',
  'resolve_finding',
  'dismiss_finding',
];

/** Tools that only read. Agent mode in the UI may call these, and nothing else. */
export const READ_TOOLS = [
  'get_context',
  'resolve_project',
  'list_organizations',
  'list_skills',
  'get_skill',
  'list_projects',
  'list_scopes',
  'get_related',
  'get_api',
  'search',
  'read_section',
  'list_findings',
] as const;

/** Reads about the caller's own proposals. Agent mode's simulated agent has none. */
const OWN_READ_TOOLS = ['list_my_proposals', 'get_review'];

export const ALL_TOOLS: readonly string[] = [...READ_TOOLS, ...OWN_READ_TOOLS, ...WRITE_TOOLS];

/** Named tool sets a client can ask for instead of listing tools one by one. */
const TOOL_PROFILES = new Map<string, readonly string[]>([
  ['all', ALL_TOOLS],
  ['read', [...READ_TOOLS, ...OWN_READ_TOOLS]],
]);

/**
 * The tools a client asked for with `?tools=` or the `x-openpurpose-tools` header: profiles and
 * tool names, comma-separated, e.g. "read,propose_learning". A shorter list costs the agent fewer
 * tokens. Nothing asked for: every tool.
 */
export function parseToolFilter(spec: string | undefined): ReadonlySet<string> | undefined {
  const parts = (spec ?? '')
    .split(',')
    .map((t) => t.trim())
    .filter(Boolean);
  if (!parts.length) return undefined;
  const unknown = parts.filter((t) => !TOOL_PROFILES.has(t) && !ALL_TOOLS.includes(t));
  if (unknown.length)
    throw new AppError(
      'bad_request',
      `Unknown tools: ${unknown.join(', ')}. Use a profile (${[...TOOL_PROFILES.keys()].join(', ')}) or tool names.`,
    );
  return new Set(parts.flatMap((t) => TOOL_PROFILES.get(t) ?? [t]));
}

/**
 * Call one read tool in-process, through the same MCP server an agent talks to,
 * so agent mode shows byte for byte what the agent gets. `a` is a simulated agent:
 * it has no proposals of its own, so get_context leaves out review feedback.
 */
export async function callReadTool(
  pool: Pool,
  a: Access,
  version: string,
  apiConfig: ApiSpecConfig | undefined,
  name: string,
  args: Record<string, unknown>,
): Promise<{ text: string; is_error: boolean }> {
  if (!(READ_TOOLS as readonly string[]).includes(name))
    throw new AppError(
      'bad_request',
      `Agent mode can only call read tools: ${READ_TOOLS.join(', ')}`,
    );
  const server = createMcpServer(pool, a, version, apiConfig, { simulated: true });
  const client = new Client({ name: 'openpurpose-agent-mode', version });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(serverSide);
    await client.connect(clientSide);
    const r = await client.callTool({ name, arguments: args });
    return {
      text: (r.content as { text?: string }[]).map((c) => c.text ?? '').join('\n'),
      is_error: !!r.isError,
    };
  } finally {
    await client.close();
    await server.close();
  }
}

export function createMcpServer(
  pool: Pool,
  a: Access,
  version: string,
  apiConfig?: ApiSpecConfig,
  opts: { simulated?: boolean; tools?: ReadonlySet<string> } = {},
): McpServer {
  const server = new McpServer(
    { name: 'openpurpose', version },
    { instructions: SERVER_INSTRUCTIONS, capabilities: { tools: {} } },
  );
  // Agent mode only ever calls read tools, so it lists only those.
  const offered = opts.simulated ? new Set<string>(READ_TOOLS) : opts.tools;
  /** server.registerTool, for the tools this caller is offered. */
  const registerTool = ((name: string, ...rest: unknown[]) => {
    if (!ALL_TOOLS.includes(name)) throw new Error(`${name} is missing from the MCP tool lists`);
    if (offered && !offered.has(name)) return undefined;
    return (server.registerTool as (...args: unknown[]) => unknown)(name, ...rest);
  }) as typeof server.registerTool;

  /**
   * Each tool call runs in its own transaction, scoped to the caller's group.
   * A successful call by a real agent is recorded for the activity overview;
   * `track` says what it touched. Agent mode in the UI isn't recorded.
   */
  const run = async (
    tool: string,
    fn: (db: Queryable, track: Track) => Promise<ToolResult>,
  ): Promise<ToolResult> => {
    try {
      return await withScope(pool, { groupId: a.group.id }, async (db) => {
        const track: Track = {};
        const result = await fn(db, track);
        if (!opts.simulated && a.isAgent && !result.isError) {
          await recordRequest(db, a, tool, WRITE_TOOLS.includes(tool) ? 'write' : 'read', track);
        }
        return result;
      });
    } catch (err) {
      const message =
        err instanceof AppError
          ? `${err.code}: ${err.message}`
          : `error: ${err instanceof Error ? err.message : String(err)}`;
      return { content: [{ type: 'text', text: message }], isError: true };
    }
  };
  const ref = (orgId: string | null, slug: string) => `${a.org(orgId)?.slug ?? '?'}/${slug}`;

  /** Scope proposals of an organization and project that wait for review. */
  const openScopeProposals = async (
    db: Queryable,
    orgId: string | null,
    projectId: string | null,
  ) =>
    (
      await db.query<{
        id: string;
        kind: string;
        heading: string;
        scope_id: string | null;
        scope_slug: string | null;
        organization_id: string | null;
        project_id: string | null;
        spec: { path_globs?: string[]; stacks?: string[]; repository_ids?: string[] } | null;
      }>(
        `SELECT x.id, x.kind, x.heading, x.scope_id, sc.slug AS scope_slug, x.organization_id, x.project_id,
                COALESCE(x.scope_spec, x.change_spec) AS spec
           FROM proposals x LEFT JOIN scopes sc ON sc.id = x.scope_id
          WHERE x.kind IN ('new_scope', 'edit_scope', 'archive_scope')
            AND x.status IN ('pending', 'changes_requested')
            AND (x.organization_id IS NOT DISTINCT FROM $1 OR x.organization_id IS NULL)
            AND (x.project_id IS NULL OR x.project_id = $2::uuid)
          ORDER BY x.created_at`,
        [orgId, projectId],
      )
    ).rows;

  /** A scope by slug (or old slug) of the project, its organization or the workspace. */
  const findScope = async (
    db: Queryable,
    slug: string,
    projectId: string | null,
    orgId: string | null,
  ): Promise<Scope> => {
    const { rows } = await db.query<Scope>(
      `SELECT ${SCOPE_COLS} FROM scopes
        WHERE archived_at IS NULL
          AND (slug = $1 OR EXISTS (SELECT 1 FROM slug_aliases x WHERE x.scope_id = scopes.id AND x.old_slug = $1))
          AND ((project_id = $2::uuid) OR (project_id IS NULL AND organization_id = $3::uuid) OR (organization_id IS NULL))
        ORDER BY slug = $1 DESC, project_id NULLS LAST, organization_id NULLS LAST LIMIT 1`,
      [slug, projectId, orgId],
    );
    const s = rows.at(0);
    if (!s) throw new AppError('not_found', `Scope "${slug}" not found; call list_scopes`);
    return s;
  };

  registerTool(
    'get_context',
    {
      title: 'Get context',
      description:
        'Get the workspace, organization, project and scope-specific guidelines that apply to the code you are about to work on. Call this before starting a task. ' +
        'Rules for this code come in full; background (purpose, glossary, organization-wide content, ...) as first sentences, except what matches task. read_section gives the full text.',
      inputSchema: {
        ...locate,
        scopes: z
          .array(z.string())
          .optional()
          .describe('Scope slugs to include even if path/stack do not match'),
        include_learnings: z.boolean().default(true),
        task: z
          .string()
          .max(500)
          .optional()
          .describe('What you are about to do, in a line, e.g. "change the primary button colour"'),
        full: z.boolean().default(false).describe('Every section in full'),
      },
    },
    (args) =>
      run('get_context', async (db, track) => {
        const built = await buildContext(db, a, args);
        track.projectId = built.project?.id;
        track.sections = built.blocks.flatMap((b) =>
          b.documents.flatMap((d) => d.sections.map((s) => ({ id: s.id, document_id: d.id }))),
        );
        if (apiConfig) refreshStale(pool, a.group.id, built.apis, apiConfig);
        // So list_scopes can show which stacks the organization's projects share.
        const { project: proj, resolution } = built;
        if (!opts.simulated && proj && resolution.remote && a.canContribute(proj.organization_id))
          await recordStacks(db, proj.id, resolution.remote.key, built.stacks);
        const ctx = built.markdown;
        const waiting = opts.simulated ? [] : await waitingOn(db, a);
        if (!waiting.length) return text(ctx);
        const lines = waiting.map(
          (w) =>
            `- \`${w.id}\` "${w.heading}" in ${w.where}: ${w.status === 'changes_requested' ? 'changes requested' : 'new comments'}${w.open_threads ? `, ${w.open_threads} open thread${w.open_threads === 1 ? '' : 's'}` : ''}`,
        );
        return text(
          `${ctx}\n\n---\n\n## Review feedback waiting on you\n\nReviewers responded to proposals you made. Read each with \`get_review\` and answer with \`reply_to_review\`, \`revise_proposal\` or \`apply_suggestion\`.\n\n${lines.join('\n')}`,
        );
      }),
  );

  registerTool(
    'resolve_project',
    {
      title: 'Resolve project',
      description:
        'Find which OpenPurpose project a repository belongs to. Returns the project, or suggestions when unknown.',
      inputSchema: { project: locate.project, remote_url: locate.remote_url },
    },
    (args) =>
      run('resolve_project', async (db, track) => {
        const r = await resolveProject(db, a, args);
        track.projectId = r.project?.id;
        return json({
          found: !!r.project,
          project: r.project && {
            slug: r.project.slug,
            ref: ref(r.project.organization_id, r.project.slug),
            name: r.project.name,
            summary: r.project.summary,
          },
          via: r.via,
          remote_key: r.remote?.key ?? null,
          suggestions: r.suggestions.map((s) => ({
            ref: `${s.organization_slug}/${s.slug}`,
            name: s.name,
            summary: s.summary,
          })),
          renamed:
            r.renamed &&
            `"${r.renamed.asked}" is an old slug. Use "${r.renamed.current}" from now on, and update .openpurpose.json if it has the old one.`,
          next: r.project
            ? 'Call get_context.'
            : 'Ask the user which project this is, then call register_repository or create_project.',
        });
      }),
  );

  registerTool(
    'list_organizations',
    {
      title: 'List organizations',
      description: 'Organizations in your workspace and whether you can read them.',
      inputSchema: {},
    },
    () =>
      run('list_organizations', () =>
        Promise.resolve(
          json({
            group: a.group.name,
            yours: a.org(a.orgId)?.slug ?? null,
            organizations: a.orgs
              .filter((o) => !o.archived_at)
              .map((o) => ({ slug: o.slug, name: o.name, readable: a.canRead(o.id) })),
          }),
        ),
      ),
  );

  registerTool(
    'list_skills',
    {
      title: 'List skills',
      description:
        'Guides for setting up and using OpenPurpose, each with a name and a one-line description. Call get_skill to read one.',
      inputSchema: {},
    },
    () => run('list_skills', async () => json(await listSkills())),
  );

  registerTool(
    'get_skill',
    {
      title: 'Get a skill',
      description:
        'The full instructions of one skill from list_skills, e.g. "init-openpurpose" to set up OpenPurpose in a repository. Follow them.',
      inputSchema: { name: z.string().describe('Skill name from list_skills') },
    },
    ({ name }) => run('get_skill', async () => text((await getSkill(name)).body)),
  );

  registerTool(
    'list_projects',
    {
      title: 'List projects',
      description: 'List or search projects you can read, by name, slug or repository.',
      inputSchema: {
        q: z.string().optional().describe('Search text'),
        organization: z
          .string()
          .optional()
          .describe('Organization slug; default: every organization you can read'),
      },
    },
    ({ q, organization }) =>
      run('list_projects', async (db) => {
        const org = organization ? a.orgBySlug(organization) : null;
        if (organization && !org)
          throw new AppError('not_found', `Organization "${organization}" not found`);
        const rows = await listProjects(db, a, { q, organizationId: org?.id ?? null });
        return json(
          rows.slice(0, 50).map((p) => ({
            ref: `${p.organization_slug}/${p.slug}`,
            name: p.name,
            summary: p.summary,
            repositories: p.repository_count,
          })),
        );
      }),
  );

  registerTool(
    'list_scopes',
    {
      title: 'List scopes',
      description:
        'List the scopes (parts of a project: some of its repositories and/or folders; or stacks across the organization or workspace) that guidelines and learnings can be filed under, ' +
        'with how many rules each holds, the scope proposals still waiting for review (pending), ' +
        "and the stacks the organization's projects use, with the scopes that cover each. Call it before create_scope or update_scope.",
      inputSchema: {
        project: z
          .string()
          .optional()
          .describe('Project slug. Omit for workspace and organization scopes only.'),
      },
    },
    ({ project }) =>
      run('list_scopes', async (db, track) => {
        const p = project ? await getProject(db, a, project) : null;
        track.projectId = p?.id;
        const orgId = p?.organization_id ?? a.orgId;
        const at = async (org: string | null, proj: string | null) =>
          (
            await db.query<Scope & { repositories: string[]; section_count: number }>(
              `SELECT slug, name, path_globs, stacks, description, ${SCOPE_SECTIONS_SQL},
              ARRAY(SELECT r.remote_key FROM scope_repositories sr JOIN repositories r ON r.id = sr.repository_id
                     WHERE sr.scope_id = scopes.id ORDER BY r.remote_key) AS repositories
         FROM scopes
        WHERE organization_id IS NOT DISTINCT FROM $1 AND project_id IS NOT DISTINCT FROM $2
          AND archived_at IS NULL
        ORDER BY position, name`,
              [org, proj],
            )
          ).rows;
        const fmt = (s: Scope & { repositories: string[]; section_count: number }) => ({
          slug: s.slug,
          name: s.name,
          ...(s.repositories.length ? { repositories: s.repositories } : {}),
          paths: s.path_globs,
          stacks: s.stacks,
          description: s.description,
          rules: s.section_count,
        });
        // Scope proposals nobody has reviewed yet: don't propose the same one again.
        const pending = (await openScopeProposals(db, orgId, p?.id ?? null)).map((x) => ({
          proposal: x.id.slice(0, 8),
          kind: x.kind,
          name: x.heading,
          ...(x.scope_slug ? { scope: x.scope_slug } : {}),
          level: x.project_id ? 'project' : 'organization',
          ...(x.spec?.path_globs?.length ? { paths: x.spec.path_globs } : {}),
          ...(x.spec?.stacks?.length ? { stacks: x.spec.stacks } : {}),
        }));
        const stacks = orgId ? await stacksOfOrganization(db, orgId) : [];
        // A stack several projects share, with no scope above them, is where shared rules belong.
        const shared = stacks.filter((s) => s.projects.length > 1 && !s.scopes.length);
        return json({
          group: (await at(null, null)).map(fmt),
          organization: orgId ? (await at(orgId, null)).map(fmt) : [],
          project: p ? (await at(p.organization_id, p.id)).map(fmt) : [],
          ...(pending.length ? { pending } : {}),
          stacks_in_organization: stacks,
          ...(shared.length
            ? {
                next: `No organization scope covers ${shared.map((s) => `${s.stack} (${s.projects.length} projects)`).join(', ')}. Read those projects with get_context(project=...), and for the rules they share call create_scope with level "organization", the stack and those rules as sections.`,
              }
            : {}),
        });
      }),
  );

  registerTool(
    'get_related',
    {
      title: 'Get related projects',
      description:
        'Projects and glossary terms linked to/from a project with [[wikilinks]], including the purpose of each related project you can read. Use this when working across services.',
      inputSchema: {
        project: z.string().describe('Project slug or org/slug'),
        include_purpose: z
          .boolean()
          .optional()
          .describe("Include each related project's purpose text (default true)"),
      },
    },
    ({ project, include_purpose }) =>
      run('get_related', async (db, track) => {
        const p = await getProject(db, a, project);
        track.projectId = p.id;
        const related = await relatedTo(db, a, p.id);
        if (related.length === 0) return text(`Nothing links to or from ${p.name} yet.`);
        const out: string[] = [`# Related to ${p.name}`];
        for (const r of related) {
          const where = r.node.organization_slug ? `${r.node.organization_slug}/` : '';
          const head =
            r.node.type === 'project'
              ? `${r.node.label} (\`${where}${r.node.slug}\`)`
              : `Term: ${r.node.label}`;
          const refs = r.refs.map((x) => `"${x.heading}"`).join(', ');
          out.push(
            '',
            `## ${r.direction === 'uses' ? '→' : '←'} ${head}`,
            r.direction === 'uses'
              ? `${p.name} refers to it in: ${refs}`
              : `It refers to ${p.name} in: ${refs}`,
          );
          if (r.node.restricted) {
            out.push(
              '',
              `_It belongs to ${a.org(r.node.organization_id)?.name ?? 'another organization'}, which you can't read._`,
            );
          } else if (
            r.node.type === 'project' &&
            include_purpose !== false &&
            r.node.project_id &&
            r.node.organization_id
          ) {
            const docs = (
              await documentsAt(
                db,
                {
                  organization_id: r.node.organization_id,
                  project_id: r.node.project_id,
                  scope_id: null,
                },
                { forAgents: true },
              )
            ).filter((d) => d.kind === 'purpose');
            for (const s of await listSections(
              db,
              docs.map((d) => d.id),
            ))
              out.push('', `### ${s.heading}`, s.body.trim());
          } else if (r.node.summary) {
            out.push('', r.node.summary);
          }
        }
        return text(out.join('\n'));
      }),
  );

  registerTool(
    'get_api',
    {
      title: 'Get API',
      description:
        'Endpoints and DTOs from the OpenAPI/Swagger spec attached to a project. Without endpoint/schema: every endpoint, one line each, ' +
        'with request and response types. With endpoint: its parameters, request body, responses and every DTO they use, as TypeScript-like interfaces. ' +
        'With schema: one DTO and what it references.',
      inputSchema: {
        project: z
          .string()
          .optional()
          .describe('Project slug or org/slug. Defaults to the project of remote_url.'),
        remote_url: z
          .string()
          .optional()
          .describe('Output of `git remote get-url origin`, when project is not given'),
        api: z.string().optional().describe('Which API, by name, when the project has several'),
        endpoint: z
          .string()
          .optional()
          .describe(
            '"METHOD /path" (e.g. "GET /orders/{id}"), an operationId, a path, or words to search for',
          ),
        schema: z.string().optional().describe('A DTO / schema name, e.g. "OrderDto"'),
        search: z
          .string()
          .optional()
          .describe(
            'Only list endpoints whose path, summary, tag or operationId contain these words',
          ),
        tag: z.string().optional().describe('Only list endpoints with this tag'),
      },
    },
    (args) =>
      run('get_api', async (db, track) => {
        let projectId: string;
        if (args.project) projectId = (await getProject(db, a, args.project)).id;
        else if (args.remote_url) {
          const r = await resolveProject(db, a, { remote_url: args.remote_url });
          if (!r.project)
            throw new AppError(
              'not_found',
              'No project is registered for that remote. Pass project instead.',
            );
          projectId = r.project.id;
        } else throw new AppError('bad_request', 'Pass project (slug or org/slug) or remote_url');
        track.projectId = projectId;
        const meta = await findApi(db, a, projectId, args.api);
        const { api } = await loadApi(db, a, meta.id);
        const p = await getProject(db, a, projectId);
        if (apiConfig) refreshStale(pool, a.group.id, [meta], apiConfig);
        return text(renderApiText(meta, api, ref(p.organization_id, p.slug), args));
      }),
  );

  registerTool(
    'search',
    {
      title: 'Search',
      description:
        'Full-text search across guidelines, business logic, glossary and learnings you can read.',
      inputSchema: {
        query: z.string().describe('Words to search for'),
        project: z
          .string()
          .optional()
          .describe('Limit to this project plus its organization and workspace-wide content'),
      },
    },
    ({ query, project }) =>
      run('search', async (db, track) => {
        const projectId = project ? (await getProject(db, a, project)).id : null;
        track.projectId = projectId;
        const hits = await searchSections(db, a, query, { projectId, limit: 15 });
        return json(
          hits.map((h) => ({
            section_id: h.section_id.slice(0, 8),
            heading: h.heading,
            mode: h.mode,
            document: h.document_title,
            where: [h.organization_slug ?? a.group.name, h.project_slug, h.scope_slug]
              .filter(Boolean)
              .join(' › '),
            snippet: h.snippet,
          })),
        );
      }),
  );

  registerTool(
    'read_section',
    {
      title: 'Read section',
      description:
        'Read one section in full, with its version (needed for update_section) and edit mode.',
      inputSchema: {
        section_id: z
          .string()
          .describe('Section id or its 8-character prefix, as shown in [s:xxxxxxxx]'),
      },
    },
    ({ section_id }) =>
      run('read_section', async (db, track) => {
        const s = await getSection(db, a, section_id);
        track.sections = [{ id: s.id, document_id: s.document_id }];
        return json({
          id: s.id,
          heading: s.heading,
          mode: s.mode,
          version: s.version,
          document_id: s.document_id,
          body: s.body,
        });
      }),
  );

  registerTool(
    'update_section',
    {
      title: 'Update section',
      description:
        'Change a section in your organization or a workspace-wide one. "open" sections change immediately; "propose" sections create a proposal for a person to review; "locked" sections are refused. Send the complete new body, not a diff.',
      inputSchema: {
        section_id: z.string(),
        body: z.string().describe('The complete new markdown body'),
        heading: z.string().optional(),
        expected_version: z
          .number()
          .int()
          .optional()
          .describe("Version you read; protects against overwriting someone else's change"),
        reason: z.string().describe('Why this change is needed, shown to the reviewer'),
      },
    },
    (x) =>
      run('update_section', async (db, track) => {
        const r = await editSection(db, a, x.section_id, {
          body: x.body,
          heading: x.heading,
          expected_version: x.expected_version,
          note: x.reason,
          rationale: x.reason,
        });
        track.documentId = r.status === 'applied' ? r.section.document_id : r.proposal.document_id;
        track.projectId = r.status === 'applied' ? null : r.proposal.project_id;
        if (r.status === 'applied' && r.proposal)
          return reply(
            `Approved automatically (proposal ${r.proposal.id.slice(0, 8)}). Section is now at version ${r.section.version}. ${AUTO_APPROVED}`,
            { tell: 'what you changed' },
          );
        return r.status === 'applied'
          ? reply(`Applied. Section is now at version ${r.section.version}.`, {
              tell: 'what you changed',
            })
          : reply(`Proposed for review (proposal ${r.proposal.id.slice(0, 8)}).`, {
              tell: PROPOSED_TELL,
              next: 'if a reviewer asks for changes, get_context lists it; answer with get_review.',
            });
      }),
  );

  registerTool(
    'add_section',
    {
      title: 'Add section',
      description:
        "Add a section to a document. get_context shows each document's id as [d:xxxxxxxx], empty ones included. Depends on the document's mode, like update_section. For lessons learned from a user's correction, use propose_learning instead. When the document doesn't exist yet, use propose_document.",
      inputSchema: {
        document_id: z
          .string()
          .describe('Document id or its 8-character prefix, as shown in [d:xxxxxxxx]'),
        heading: z.string(),
        body: z.string(),
        reason: z.string(),
      },
    },
    (x) =>
      run('add_section', async (db, track) => {
        const r = await addSection(db, a, x.document_id, {
          heading: x.heading,
          body: x.body,
          note: x.reason,
          rationale: x.reason,
        });
        track.documentId = r.status === 'applied' ? r.section.document_id : r.proposal.document_id;
        if (r.status === 'applied' && r.proposal)
          return reply(
            `Approved automatically (proposal ${r.proposal.id.slice(0, 8)}): added section ${r.section.id.slice(0, 8)}. ${AUTO_APPROVED}`,
            { tell: 'what you added' },
          );
        return r.status === 'applied'
          ? reply(`Added section \`[s:${r.section.id.slice(0, 8)}]\`.`, { tell: 'what you added' })
          : reply(`Proposed for review (proposal ${r.proposal.id.slice(0, 8)}).`, {
              tell: PROPOSED_TELL,
            });
      }),
  );

  registerTool(
    'archive_section',
    {
      title: 'Archive section',
      description:
        'Archive a section that is outdated or repeats another one. Agents stop getting it, and a person can restore it in OpenPurpose with its history. Depends on the section\'s mode, like update_section: "open" sections are archived now, "propose" sections create a proposal, "locked" ones are refused. To fix a section, use update_section instead.',
      inputSchema: {
        section_id: z
          .string()
          .describe('Section id or its 8-character prefix, as shown in [s:xxxxxxxx]'),
        reason: z
          .string()
          .min(1)
          .describe(
            'Why it should go, shown to the reviewer, e.g. "Repeats the Glossary term Scope"',
          ),
      },
    },
    (x) =>
      run('archive_section', async (db, track) => {
        const r = await archiveSection(db, a, x.section_id, { rationale: x.reason });
        track.documentId = r.status === 'applied' ? r.section.document_id : r.proposal.document_id;
        const name = r.status === 'applied' ? r.section.heading : r.proposal.heading;
        if (r.status === 'proposed')
          return text(
            `Proposed archiving "${name}" (proposal ${r.proposal.id.slice(0, 8)}). Tell the user in one line that you proposed it and that they can approve it in the OpenPurpose Inbox.`,
          );
        return text(
          `${r.proposal ? `Approved automatically (proposal ${r.proposal.id.slice(0, 8)}): archived` : 'Archived'} "${name}". Agents no longer get it; a person can restore it in OpenPurpose. Tell the user in one line that you archived it.`,
        );
      }),
  );

  registerTool(
    'move_section',
    {
      title: 'Move section',
      description:
        'Move a section to another document of your organization, e.g. a term from Guidelines into the Glossary, or a learning that became a guideline. It keeps its id and history. get_context shows document ids as [d:xxxxxxxx]. Moves now when both the section and the target document are "open"; otherwise it creates a proposal. Locked sections and documents are refused. When the target document doesn\'t exist yet, create it with propose_document first.',
      inputSchema: {
        section_id: z
          .string()
          .describe('Section id or its 8-character prefix, as shown in [s:xxxxxxxx]'),
        document_id: z
          .string()
          .describe('The document to move it to: its id or 8-character prefix, as in [d:xxxxxxxx]'),
        position: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Where in that document: 0 = first. Leave out to put it last.'),
        reason: z.string().min(1).describe('Why it belongs there, shown to the reviewer'),
      },
    },
    (x) =>
      run('move_section', async (db, track) => {
        const r = await moveSection(db, a, x.section_id, x.document_id, {
          position: x.position ?? null,
          rationale: x.reason,
        });
        track.documentId = r.status === 'applied' ? r.section.document_id : r.proposal.document_id;
        if (r.status === 'proposed')
          return text(
            `Proposed moving "${r.proposal.heading}" (proposal ${r.proposal.id.slice(0, 8)}). Tell the user in one line that you proposed it and that they can approve it in the OpenPurpose Inbox.`,
          );
        return text(
          `${r.proposal ? `Approved automatically (proposal ${r.proposal.id.slice(0, 8)}): moved` : 'Moved'} "${r.section.heading}" to document [d:${r.section.document_id.slice(0, 8)}]. Its id stays [s:${r.section.id.slice(0, 8)}]. Tell the user in one line that you moved it.`,
        );
      }),
  );

  registerTool(
    'propose_document',
    {
      title: 'Propose document',
      description:
        'Suggest a new document, with its first sections, when a project, organization or scope lacks one, e.g. a glossary or the business logic of a new project. Check get_context first: it lists the documents that exist, empty ones included, and add_section adds to those. A person approves the document before it exists; if your token can edit there, it is created right away. Afterwards, tell the user in one line that you proposed it. Pass the same project/remote_url you used for get_context.',
      inputSchema: {
        title: z.string().describe('The document title, e.g. "Glossary" or "Business logic"'),
        kind: z
          .enum(PROPOSABLE_DOC_KINDS as [DocumentSpec['kind'], ...DocumentSpec['kind'][]])
          .describe(
            'purpose: what it is for and who uses it. business_logic: domain rules. glossary: one section per term. guidelines: how to build it. reference: anything else to look up.',
          ),
        slug: z.string().optional().describe('Lower-case, dashes; derived from title when omitted'),
        sections: z
          .array(
            z.object({
              heading: z.string().describe('The section heading, e.g. "Order lifecycle"'),
              body: z.string().describe('Markdown. Use "###" or deeper for headings inside it.'),
            }),
          )
          .optional()
          .describe(
            'Its first sections, reviewed together with the document. Write the ones you can fill from the code and README now.',
          ),
        reason: z.string().describe('Why this document is needed, in a sentence or two'),
        project: locate.project,
        remote_url: locate.remote_url,
        level: z
          .enum(['project', 'organization'])
          .optional()
          .describe(
            'project (default): this project. organization: every project in your organization.',
          ),
        scope: z
          .string()
          .optional()
          .describe('Put it under this scope slug instead, e.g. "angular-frontend"'),
      },
    },
    (x) =>
      run('propose_document', async (db, track) => {
        const r = await resolveProject(db, a, { project: x.project, remote_url: x.remote_url });
        const project = r.project;
        track.projectId = project?.id;
        const orgId = project?.organization_id ?? a.orgId;
        let level: Level;
        let label: string;
        if (x.scope) {
          const s = await findScope(db, x.scope, project?.id ?? null, orgId);
          level = { organization_id: s.organization_id, project_id: s.project_id, scope_id: s.id };
          label = s.name;
        } else if (x.level === 'organization') {
          if (!orgId)
            throw new AppError('bad_request', 'No organization known; pass project or remote_url.');
          level = { organization_id: orgId, project_id: null, scope_id: null };
          label = a.org(orgId)?.name ?? orgId;
        } else {
          if (!project)
            throw new AppError(
              'bad_request',
              'No project resolved; pass project or remote_url, or use level "organization".',
            );
          level = {
            organization_id: project.organization_id,
            project_id: project.id,
            scope_id: null,
          };
          label = project.name;
        }
        const result = await proposeDocument(db, a, level, {
          title: x.title,
          kind: x.kind,
          slug: x.slug,
          sections: x.sections,
          rationale: x.reason,
          context: { remote: r.remote?.key ?? null },
        });
        const count = (n: number) => `${n} section${n === 1 ? '' : 's'}`;
        if (result.status === 'applied') {
          track.documentId = result.document.id;
          const d = result.document;
          const next = `Add more sections with add_section(document_id="${d.id.slice(0, 8)}").`;
          return text(
            result.proposal
              ? `Document "${d.title}" \`[d:${d.id.slice(0, 8)}]\` approved automatically in **${label}** with ${count(result.sections.length)} (proposal ${result.proposal.id.slice(0, 8)}). ${AUTO_APPROVED} Tell the user in one line. ${next}`
              : `Created document "${d.title}" \`[d:${d.id.slice(0, 8)}]\` in **${label}** with ${count(result.sections.length)}. Tell the user in one line. ${next}`,
          );
        }
        const p = result.proposal;
        const sections = count(documentSections(p.body).length);
        return text(
          [
            `Document "${p.heading}" proposed for **${label}** with ${sections} (proposal ${p.id.slice(0, 8)}).`,
            'Tell the user in one line that you proposed it and that they can approve it in the OpenPurpose Inbox.',
            'It exists once a person approves it, so add_section can\'t reach it yet. To change or add sections before then, call revise_proposal with the whole text: a "## Heading" line starts each section.',
          ].join(' '),
        );
      }),
  );

  registerTool(
    'propose_learning',
    {
      title: 'Propose learning',
      description:
        'Record something the user taught you so every agent gets it next time. It is filed under the most specific matching scope (e.g. only the Angular frontend of this project), and a person approves it first; they can also promote it to the whole organization or workspace. Pass the same remote_url and path you used for get_context, with the stacks it returned.',
      inputSchema: {
        heading: z
          .string()
          .describe('The rule in one line, e.g. "Every user action must be undoable"'),
        body: z
          .string()
          .describe(
            'The rule in detail: what to do, what not to do, and a short example if useful',
          ),
        rationale: z
          .string()
          .describe("What happened: the user's correction, in a sentence or two"),
        ...locate,
        scope: z
          .string()
          .optional()
          .describe('File under this scope slug instead of the automatic choice'),
        level: z
          .enum(['auto', 'project', 'organization', 'group'])
          .optional()
          .describe(
            'auto (default): most specific scope. project: whole project. organization: your whole organization. group: the whole workspace, every organization (a reviewer must agree).',
          ),
      },
    },
    (x) =>
      run('propose_learning', async (db, track) => {
        const r = await resolveProject(db, a, { project: x.project, remote_url: x.remote_url });
        const project = r.project;
        track.projectId = project?.id;
        const orgId = project?.organization_id ?? a.orgId;
        let target: Level & { label: string };
        if (x.level === 'group') {
          target = { organization_id: null, project_id: null, scope_id: null, label: a.group.name };
        } else if (x.level === 'organization') {
          if (!orgId)
            throw new AppError('bad_request', 'No organization known; pass project or remote_url.');
          target = {
            organization_id: orgId,
            project_id: null,
            scope_id: null,
            label: a.org(orgId)?.name ?? orgId,
          };
        } else if (x.level === 'project') {
          if (!project)
            throw new AppError(
              'bad_request',
              'No project resolved; pass project or remote_url, or use level "organization".',
            );
          target = {
            organization_id: project.organization_id,
            project_id: project.id,
            scope_id: null,
            label: project.name,
          };
        } else if (x.scope) {
          const s = await findScope(db, x.scope, project?.id ?? null, orgId);
          target = {
            organization_id: s.organization_id,
            project_id: s.project_id,
            scope_id: s.id,
            label: s.name,
          };
        } else {
          if (!project)
            throw new AppError(
              'bad_request',
              'No project resolved for this repository. Ask the user which project it is (register_repository), or pass level "organization".',
            );
          target = (await resolveTarget(db, a, project.organization_id, project, x)).target;
        }
        const p = await proposeLearning(db, a, {
          heading: x.heading,
          body: x.body,
          rationale: x.rationale,
          organization_id: target.organization_id,
          project_id: target.project_id,
          scope_id: target.scope_id,
          context: {
            remote: r.remote?.key ?? null,
            path: x.path ?? null,
            stacks: x.stacks ?? [],
            manifests: (x.manifests ?? []).map((m) => m.path),
          },
        });
        if (p.auto_approved)
          return reply(
            `Learning approved automatically for **${target.label}** (proposal ${p.id.slice(0, 8)}). ${AUTO_APPROVED}`,
            { tell: 'what the learning says' },
          );
        return reply(
          `Learning proposed for **${target.label}** (proposal ${p.id.slice(0, 8)}). It applies once a person approves it.`,
          { tell: PROPOSED_TELL },
        );
      }),
  );

  registerTool(
    'list_my_proposals',
    {
      title: 'List my proposals',
      description:
        "Your proposals and learnings that are still open, with whether the next move is yours (feedback waiting) or the reviewers'.",
      inputSchema: {},
    },
    () =>
      run('list_my_proposals', async (db) => {
        const rows = await listProposals(db, a, {
          status: 'open',
          createdBy: a.actor.id,
          limit: 50,
        });
        if (!rows.length) return text('You have no open proposals.');
        return json(
          rows.map((p) => ({
            id: p.id,
            heading: p.heading,
            kind: p.kind,
            status: p.status,
            revision: p.revision,
            next_move: p.awaiting === 'author' ? 'yours' : 'reviewers',
            open_threads: p.open_threads,
            where: [p.organization_name ?? a.group.name, p.project_name, p.scope_name]
              .filter(Boolean)
              .join(' › '),
          })),
        );
      }),
  );

  const lines = (f: Finding) =>
    f.line_start
      ? `:${f.line_start}${f.line_end && f.line_end !== f.line_start ? `-${f.line_end}` : ''}`
      : '';
  const STATUS_LABEL: Record<Finding['status'], string> = {
    new: 'new',
    todo: 'to do',
    ask_later: 'ask me later',
    dismissed: 'dismissed',
    solved: 'solved',
  };
  const findingLine = (f: Finding) =>
    `- \`${f.id.slice(0, 8)}\` **${f.title}** in \`${f.file}${lines(f)}\` (${STATUS_LABEL[f.status]})`;
  const findingInFull = (f: Finding) =>
    [
      `### \`${f.id.slice(0, 8)}\` ${f.title}`,
      '',
      `- Status: ${STATUS_LABEL[f.status]}${f.status_note ? ` (${f.status_note})` : ''}${f.solved_ref ? `, solved in ${f.solved_ref}` : ''}`,
      `- File: \`${f.file}${lines(f)}\`${f.commit_sha ? `, reported at commit \`${f.commit_sha.slice(0, 12)}\`` : ''}`,
      `- Filed under: ${f.where}, by ${f.created_by_name ?? 'unknown'} on ${new Date(f.created_at).toISOString().slice(0, 10)}`,
      '',
      '**Problem**',
      '',
      f.problem || '_(not described)_',
      '',
      '**Proposed fix**',
      '',
      f.proposed_fix || '_(none given)_',
    ].join('\n');

  registerTool(
    'report_finding',
    {
      title: 'Report finding',
      description:
        "Record a real problem you noticed outside your task and didn't fix (a bug, a security risk, broken behaviour; not a style preference), so it isn't lost. " +
        'It is filed under the most specific scope of the file, and a person sorts it. If open findings look like the same problem, nothing is filed and they are listed instead. ' +
        'Pass the same remote_url you used for get_context, with the stacks it returned.',
      inputSchema: {
        file: z
          .string()
          .describe('Repo-relative path of the file with the problem, e.g. "server/src/mcp.ts"'),
        line_start: z.number().int().min(1).optional(),
        line_end: z.number().int().min(1).optional(),
        title: z
          .string()
          .describe(
            'The problem in one line a person can scan, e.g. "Token prefix lookup can match two findings"',
          ),
        problem: z
          .string()
          .describe('What is wrong and how you noticed: the evidence, in a few sentences'),
        proposed_fix: z.string().describe('How you would fix it: the steps, and what to test'),
        commit_sha: z
          .string()
          .optional()
          .describe(
            'Output of `git rev-parse HEAD`, so whoever fixes it can see what changed since',
          ),
        project: locate.project,
        remote_url: locate.remote_url,
        stacks: locate.stacks,
        manifests: locate.manifests,
        even_if_similar: z
          .boolean()
          .optional()
          .describe(
            'File it even though similar findings exist, because you checked and it is a different problem',
          ),
      },
    },
    (x) =>
      run('report_finding', async (db, track) => {
        const r = await resolveProject(db, a, { project: x.project, remote_url: x.remote_url });
        const project = r.project;
        if (!project)
          throw new AppError(
            'bad_request',
            'No project resolved for this repository. Ask the user which project it is (register_repository).',
          );
        track.projectId = project.id;
        const { target } = await resolveTarget(db, a, project.organization_id, project, {
          ...x,
          path: x.file,
        });
        const { finding, similar } = await reportFinding(
          db,
          a,
          {
            organization_id: project.organization_id,
            project_id: project.id,
            scope_id: target.scope_id,
            file: x.file,
            line_start: x.line_start,
            line_end: x.line_end,
            title: x.title,
            problem: x.problem,
            proposed_fix: x.proposed_fix,
            commit_sha: x.commit_sha,
            remote: r.remote?.key ?? null,
            context: { stacks: x.stacks ?? [], manifests: (x.manifests ?? []).map((m) => m.path) },
          },
          { evenIfSimilar: x.even_if_similar },
        );
        if (!finding) {
          return text(
            `Not filed yet: these open findings look like the same problem.\n\n${similar.map(findingLine).join('\n')}\n\n` +
            'Read them with `list_findings` (status "open"). If yours is one of them, tell the user and leave it. If it is a different problem, call `report_finding` again with `even_if_similar: true`.',
          );
        }
        if (finding.status === 'todo')
          return text(
            `Finding \`${finding.id.slice(0, 8)}\` filed as to do under **${finding.where}**: an admin lets you skip sorting. Tell the user in one line that you reported it.`,
          );
        return text(
          `Finding \`${finding.id.slice(0, 8)}\` filed under **${finding.where}**. A person will sort it; tell the user in one line that you reported it.`,
        );
      }),
  );

  registerTool(
    'list_findings',
    {
      title: 'List findings',
      description:
        "Problems agents found and nobody has fixed yet, with what's wrong and the proposed fix. " +
        'Use it when the user asks whether there is anything you could fix. Only fix "to do" findings the user agrees to; "ask me later" ones need the user\'s decision first.',
      inputSchema: {
        ...locate,
        path: z
          .string()
          .optional()
          .describe(
            'Only findings under this folder, or the folder of this file, e.g. "server/src". Leave empty for the whole project',
          ),
        status: z
          .enum(['open', ...FINDING_STATUSES] as ['open', ...Finding['status'][]])
          .optional()
          .describe('Default "todo". "open": new, to do and ask me later.'),
      },
    },
    (x) =>
      run('list_findings', async (db, track) => {
        const r = await resolveProject(db, a, { project: x.project, remote_url: x.remote_url });
        if (!r.project)
          throw new AppError(
            'bad_request',
            'No project resolved for this repository; pass project or remote_url.',
          );
        track.projectId = r.project.id;
        const status = x.status ?? 'todo';
        const found = await listFindings(db, a, {
          projectId: r.project.id,
          path: folderOf(x.path),
          statuses: status === 'open' ? OPEN_FINDING_STATUSES : [status],
          limit: 50,
        });
        const label = status === 'open' ? 'open' : `"${STATUS_LABEL[status]}"`;
        const folder = folderOf(x.path);
        if (!found.length)
          return text(
            `No ${label} findings in ${r.project.name}${folder ? ` under \`${folder}/\`` : ''}.`,
          );
        return text(
          [
            `# ${found.length} ${label} finding${found.length === 1 ? '' : 's'} in ${r.project.name}`,
            '',
            ...found.map(findingInFull),
            '',
            'The proposed fix was written at the commit shown; check the code again before you follow it. After fixing one, call `resolve_finding`.',
          ]
            .join('\n\n')
            .replace(/\n{3,}/g, '\n\n'),
        );
      }),
  );

  registerTool(
    'update_finding',
    {
      title: 'Update finding',
      description:
        'Correct a finding you reported while it is still open: a wrong commit, file or lines, a clearer title, problem or fix. ' +
        'Send only what changes. A person still decides what happens to it.',
      inputSchema: {
        id: z.string().describe("The finding's id, or its first 8 characters as listed"),
        file: z.string().optional().describe('Repo-relative path of the file with the problem'),
        line_start: z.number().int().min(1).optional(),
        line_end: z.number().int().min(1).optional(),
        title: z.string().optional(),
        problem: z.string().optional(),
        proposed_fix: z.string().optional(),
        commit_sha: z
          .string()
          .optional()
          .describe('Output of `git rev-parse HEAD` at the time you noticed the problem'),
        remote_url: locate.remote_url,
        stacks: locate.stacks,
        manifests: locate.manifests,
      },
    },
    (x) =>
      run('update_finding', async (db, track) => {
        const before = await getFindingByRef(db, a, x.id);
        track.projectId = before.project_id;
        let scopeId: string | null | undefined;
        if (x.file !== undefined) {
          // The file decides the scope, as when reporting.
          const { project } = await resolveProject(db, a, {
            project: `${before.organization_slug}/${before.project_slug}`,
            remote_url: x.remote_url,
          });
          if (!project) throw new AppError('not_found', "The finding's project is gone.");
          scopeId = (
            await resolveTarget(db, a, project.organization_id, project, { ...x, path: x.file })
          ).target.scope_id;
        }
        const f = await updateFinding(db, a, before.id, {
          file: x.file,
          scope_id: scopeId,
          line_start: x.line_start,
          line_end: x.line_end,
          title: x.title,
          problem: x.problem,
          proposed_fix: x.proposed_fix,
          commit_sha: x.commit_sha,
        });
        return text(`Finding \`${f.id.slice(0, 8)}\` is updated.\n\n${findingInFull(f)}`);
      }),
  );

  registerTool(
    'resolve_finding',
    {
      title: 'Resolve finding',
      description:
        'Mark a finding solved after you fixed it. It is hidden from the list from then on; a person can reopen it.',
      inputSchema: {
        id: z.string().describe("The finding's id, or its first 8 characters as listed"),
        solved_ref: z.string().describe('The commit SHA or pull request URL with the fix'),
        note: z.string().describe('What you changed, in one line'),
      },
    },
    (x) =>
      run('resolve_finding', async (db, track) => {
        const f = await setFindingStatus(db, a, x.id, {
          status: 'solved',
          solved_ref: x.solved_ref,
          note: x.note,
        });
        track.projectId = f.project_id;
        return text(`Finding \`${f.id.slice(0, 8)}\` "${f.title}" is solved.`);
      }),
  );

  registerTool(
    'dismiss_finding',
    {
      title: 'Dismiss finding',
      description:
        "Dismiss an open finding that isn't a real problem: it can't happen, it was already fixed elsewhere, or it's wrong about the code. " +
        'Check the code first and ask the user before you dismiss one. The reason is shown to people, who can reopen it.',
      inputSchema: {
        id: z.string().describe("The finding's id, or its first 8 characters as listed"),
        reason: z
          .string()
          .describe(
            'Why it is not a real problem, in a sentence or two, e.g. "PKCE already rejects a code started in another browser."',
          ),
      },
    },
    (x) =>
      run('dismiss_finding', async (db, track) => {
        const f = await setFindingStatus(db, a, x.id, { status: 'dismissed', note: x.reason });
        track.projectId = f.project_id;
        return text(
          `Finding \`${f.id.slice(0, 8)}\` "${f.title}" is dismissed. A person can reopen it.`,
        );
      }),
  );

  registerTool(
    'get_review',
    {
      title: 'Get review',
      description:
        "Read the review of a proposal: current text with line numbers, open comment threads, suggested replacements and the reviewers' verdict.",
      inputSchema: {
        proposal_id: z.string().describe('Proposal id, or its first 8 characters'),
      },
    },
    ({ proposal_id }) =>
      run('get_review', async (db) => {
        const p = await getProposalDetail(db, a, proposal_id);
        return text(renderReviewForAgent(p, await getReview(db, a, p.id)));
      }),
  );

  registerTool(
    'reply_to_review',
    {
      title: 'Reply to review',
      description:
        'Answer a review thread (thread_id), or start a new comment on lines of the current text (line_start/line_end) or on the whole proposal. Use this to explain, ask the reviewer something, or say what you changed.',
      inputSchema: {
        proposal_id: z.string().describe('Proposal id, or its first 8 characters'),
        body: z.string().describe('Your reply, in markdown'),
        thread_id: z.string().optional().describe('Thread to answer; omit to start a new thread'),
        line_start: z
          .number()
          .int()
          .optional()
          .describe('New thread only: first line (1-based) of the current text'),
        line_end: z.number().int().optional(),
        resolve: z.boolean().optional().describe('Also mark the thread resolved'),
      },
    },
    (x) =>
      run('reply_to_review', async (db) => {
        const t = await addComment(db, a, x.proposal_id, {
          body: x.body,
          thread_id: x.thread_id,
          line_start: x.line_start,
          line_end: x.line_end,
        });
        if (x.resolve) await setResolved(db, a, t.id, true);
        return text(`Replied in thread ${t.id}${x.resolve ? ' and resolved it' : ''}.`);
      }),
  );

  registerTool(
    'revise_proposal',
    {
      title: 'Revise proposal',
      description:
        'Replace the proposed text with a new revision after review feedback. Send the complete new text. If changes were requested, this hands it back to the reviewers.',
      inputSchema: {
        proposal_id: z.string().describe('Proposal id, or its first 8 characters'),
        body: z.string().describe('The complete new text'),
        heading: z.string().optional(),
        note: z.string().describe('What you changed and why, shown in the review timeline'),
        resolve: z.array(z.string()).optional().describe('Ids of threads this revision addresses'),
      },
    },
    (x) =>
      run('revise_proposal', async (db, track) => {
        const p = await reviseProposal(db, a, x.proposal_id, {
          body: x.body,
          heading: x.heading,
          note: x.note,
          resolve: x.resolve,
        });
        Object.assign(track, { projectId: p.project_id, documentId: p.document_id });
        return reply(`Saved revision ${p.revision}. Status: ${p.status.replace('_', ' ')}.`, {
          tell: 'what you changed for the reviewer',
          next: 'answer any thread this revision does not settle with reply_to_review.',
        });
      }),
  );

  registerTool(
    'apply_suggestion',
    {
      title: 'Apply suggestion',
      description:
        "Accept a reviewer's suggested replacement for some lines. Creates a new revision and resolves the thread.",
      inputSchema: { comment_id: z.string().describe('The comment id given in get_review') },
    },
    ({ comment_id }) =>
      run('apply_suggestion', async (db, track) => {
        const p = await applySuggestion(db, a, comment_id);
        Object.assign(track, { projectId: p.project_id, documentId: p.document_id });
        return reply(`Applied. The proposal is now at revision ${p.revision}.`, {
          tell: "which of the reviewer's suggestions you accepted",
        });
      }),
  );

  registerTool(
    'register_repository',
    {
      title: 'Register repository',
      description:
        'Map a git repository to an existing project in your organization, after the user has told you which project it belongs to.',
      inputSchema: {
        remote_url: z.string().describe('Output of `git remote get-url origin`'),
        project: z.string().describe('Project slug'),
      },
    },
    (x) =>
      run('register_repository', async (db, track) => {
        const repo = await addRepository(db, a, x.project, x.remote_url);
        track.projectId = repo.project_id;
        // Same repository name under another remote: most likely the repository moved.
        const name = tryParseRemote(repo.remote_url)?.repo.toLowerCase();
        const moved = (await listRepositories(db, repo.project_id)).filter(
          (r) => r.id !== repo.id && tryParseRemote(r.remote_url)?.repo.toLowerCase() === name,
        );
        const note = moved.length
          ? `\n\nThis project is also mapped to ${moved.map((r) => `\`${r.remote_key}\``).join(', ')}. If the repository moved, tell the user they can remove the old mapping on the project's page in OpenPurpose.`
          : '';
        return reply(`Mapped ${repo.remote_key} to project "${x.project}".${note}`, {
          tell: 'which project the repository now belongs to',
          next: `write .openpurpose.json with {"project": "${x.project}"} in the repo root, then call get_context again.`,
        });
      }),
  );

  /** The repository of a project with this remote key, or a not_found that says what to do. */
  const repositoryOf = async (
    db: Queryable,
    projectId: string,
    remoteKey: string,
    label: string,
  ) => {
    const { rows } = await db.query<{ id: string }>(
      'SELECT id FROM repositories WHERE project_id = $1 AND remote_key = $2',
      [projectId, remoteKey],
    );
    const repo = rows.at(0);
    if (!repo)
      throw new AppError(
        'not_found',
        `${remoteKey} isn't a repository of ${label}; call register_repository first.`,
      );
    return repo.id;
  };

  /**
   * How a scope with these paths and stacks overlaps the scopes, and the scope proposals, at the
   * same level. A scope that shares a path or a stack with another one repeats it: refused.
   */
  const checkOverlaps = async (
    db: Queryable,
    level: { organization_id: string | null; project_id: string | null },
    rule: { path_globs?: string[]; stacks?: string[]; repository_ids?: string[] },
    except: string | null,
  ): Promise<string[]> => {
    // Scopes bound to different repositories never apply to the same file. Unbound: project-wide.
    const mine = rule.repository_ids ?? [];
    const meets = (theirs: string[]) =>
      !mine.length || !theirs.length || theirs.some((id) => mine.includes(id));
    const all = (
      await db.query<Scope>(
        `SELECT ${SCOPE_COLS} FROM scopes
          WHERE organization_id IS NOT DISTINCT FROM $1 AND project_id IS NOT DISTINCT FROM $2
            AND archived_at IS NULL AND id IS DISTINCT FROM $3::uuid`,
        [level.organization_id, level.project_id, except],
      )
    ).rows;
    const scopes = all.filter((s) => meets(s.repository_ids));
    const proposals = (await openScopeProposals(db, level.organization_id, level.project_id))
      // The same level only, as for the scopes above: a group proposal is no organization's.
      .filter(
        (x) => x.organization_id === level.organization_id && x.project_id === level.project_id,
      )
      .flatMap((x) => {
        const slug = `proposal ${x.id.slice(0, 8)}`;
        if (x.kind === 'new_scope')
          return [
            {
              id: x.id,
              slug,
              name: x.heading,
              project_id: x.project_id,
              path_globs: x.spec?.path_globs ?? [],
              stacks: x.spec?.stacks ?? [],
              repository_ids: x.spec?.repository_ids ?? [],
            },
          ];
        // A pending change that moves another scope counts with where it would move it.
        const cur = all.find((s) => s.id === x.scope_id);
        if (x.kind !== 'edit_scope' || !cur) return [];
        if (!x.spec?.path_globs && !x.spec?.stacks && !x.spec?.repository_ids) return [];
        return [
          {
            id: x.id,
            slug,
            name: `${cur.name} (as changed by ${slug})`,
            project_id: x.project_id,
            path_globs: x.spec.path_globs ?? cur.path_globs,
            stacks: x.spec.stacks ?? cur.stacks,
            repository_ids: x.spec.repository_ids ?? cur.repository_ids,
          },
        ];
      })
      .filter((x) => meets(x.repository_ids));
    const found: ScopeOverlap[] = [
      ...scopeOverlaps(rule, scopes),
      ...scopeOverlaps(rule, proposals),
    ];
    const same = found.find((o) => o.kind === 'same');
    if (same) {
      const isProposal = same.scope.slug.startsWith('proposal ');
      throw new AppError(
        'conflict',
        isProposal
          ? `"${same.scope.name}" (${same.scope.slug}) already covers ${same.on} and waits for review. Change it with revise_proposal instead of proposing another scope.`
          : `Scope "${same.scope.name}" (\`${same.scope.slug}\`) already covers ${same.on}. Add rules to it, or change it with update_scope(scope="${same.scope.slug}").`,
      );
    }
    return found.map((o) =>
      o.kind === 'inside'
        ? `It lies inside "${o.scope.name}" (${o.on}): agents there get both, so give it only the rules that differ.`
        : `"${o.scope.name}" lies inside it (${o.on}) and stays the more specific one there.`,
    );
  };

  /**
   * The server doesn't see the repository, so the agent counts the files a scope's paths match
   * (git ls-files) and sends the number. The count covers the agent's repository only, so 0 is
   * refused only where that is every repository the scope can apply to: a project scope bound to
   * this repository, or an unbound one of a project with no other repository. And only when it
   * matches by path alone: with stacks it still applies. Otherwise 0 gets a note in the reply.
   */
  const checkMatchingFiles = async (
    db: Queryable,
    x: { paths?: string[]; stacks: string[]; matching?: number },
    scope: { project_id: string | null; repository_ids: string[] },
    remoteKey: string | null,
  ): Promise<string> => {
    const { paths, stacks, matching } = x;
    if (!paths?.length) return '';
    const check = `git ls-files -- ${paths.map((g) => `'${g}'`).join(' ')} | wc -l`;
    if (matching === undefined)
      return ` Check that its paths match files with \`${check}\`, and send the count as matching_files next time.`;
    if (matching > 0) return '';
    let everywhere = false;
    if (scope.project_id && remoteKey) {
      const repos = (
        await db.query<{ id: string; remote_key: string }>(
          'SELECT id, remote_key FROM repositories WHERE project_id = $1',
          [scope.project_id],
        )
      ).rows;
      const here = repos.find((r) => r.remote_key === remoteKey)?.id;
      const applies = scope.repository_ids.length ? scope.repository_ids : repos.map((r) => r.id);
      everywhere = !!here && applies.length > 0 && applies.every((id) => id === here);
    }
    if (everywhere && !stacks.length)
      throw new AppError(
        'bad_request',
        `The paths match no file in this repository, the only one the scope applies to, so it would never apply. Fix the globs (check with \`${check}\`), or match by stacks instead.`,
      );
    return ' Its paths match no file in this repository; check that they match in the other repositories it applies to.';
  };
  const matchingFiles = z
    .number()
    .int()
    .min(0)
    .optional()
    .describe(
      "How many files the paths match in this repository. Count them before you call, e.g. `git ls-files -- 'packages/lint/**' | wc -l`. 0 means the globs are wrong: fix them first.",
    );

  registerTool(
    'create_scope',
    {
      title: 'Create scope',
      description:
        'Suggest a new scope: a part of a project (some folders, stacks or one of its repositories) that needs its own guidelines and learnings, e.g. "Lint package" for packages/lint/**. Call list_scopes first: when a scope or a pending proposal already covers the part, change that one (update_scope, revise_proposal) instead. ' +
        'How it matches: paths for folders of this repository ("apps/web/**"); stacks for a technology wherever it appears ("angular"); paths with this_repository_only when the project has several repositories and the glob could match in another; level "organization" with stacks for rules several projects share. ' +
        'Name it after what the code is ("Angular frontend"), not where it is. Before you call, count the files its paths match with git ls-files and send matching_files. ' +
        'Send its first guidelines as sections: a scope without rules changes nothing for agents. A person approves it, sections included; if your token can edit the organization, it is created right away. Pass the same project/remote_url you used for get_context.',
      inputSchema: {
        name: z.string().describe('Short name a person recognises, e.g. "Angular frontend"'),
        slug: z.string().optional().describe('Lower-case, dashes; derived from name when omitted'),
        description: z
          .string()
          .describe('What this part of the code is, and which rules belong here and not elsewhere'),
        paths: z
          .array(z.string())
          .optional()
          .describe('Repo-relative path globs it covers, e.g. ["packages/lint/**"]'),
        matching_files: matchingFiles,
        stacks: z
          .array(z.string())
          .optional()
          .describe('Stack tags it covers, e.g. ["angular"]. Matches when any path or stack does.'),
        this_repository_only: z
          .boolean()
          .optional()
          .describe(
            'Bind it to the repository of remote_url, for a project with several repositories',
          ),
        sections: z
          .array(
            z.object({
              heading: z.string().describe('The rule in a few words, e.g. "Rules are kebab-case"'),
              body: z.string().describe('Markdown. Use "###" or deeper for headings inside it.'),
            }),
          )
          .optional()
          .describe('Its first guidelines: the rules that hold here and not elsewhere'),
        reason: z.string().describe('Why it needs its own scope, in a sentence or two'),
        project: locate.project,
        remote_url: locate.remote_url,
        level: z
          .enum(['project', 'organization'])
          .optional()
          .describe(
            'project (default): a part of this project. organization: a kind of code across every project in your organization.',
          ),
      },
    },
    (x) =>
      run('create_scope', async (db, track) => {
        const r = await resolveProject(db, a, { project: x.project, remote_url: x.remote_url });
        const project = r.project;
        track.projectId = project?.id;
        let level: { organization_id: string | null; project_id: string | null };
        let label: string;
        if (x.level === 'organization') {
          const orgId = project?.organization_id ?? a.orgId;
          if (!orgId)
            throw new AppError('bad_request', 'No organization known; pass project or remote_url.');
          level = { organization_id: orgId, project_id: null };
          label = a.org(orgId)?.name ?? orgId;
        } else {
          if (!project)
            throw new AppError(
              'bad_request',
              'No project resolved; pass project or remote_url, or use level "organization".',
            );
          level = { organization_id: project.organization_id, project_id: project.id };
          label = project.name;
        }
        if (!x.paths?.length && !x.stacks?.length && !x.this_repository_only)
          throw new AppError(
            'bad_request',
            'A scope needs paths, stacks or this_repository_only, or it never applies.',
          );
        let repositoryIds: string[] | undefined;
        if (x.this_repository_only) {
          if (!level.project_id || !r.remote)
            throw new AppError(
              'bad_request',
              'this_repository_only needs a project and remote_url.',
            );
          repositoryIds = [await repositoryOf(db, level.project_id, r.remote.key, label)];
        }
        const matched = await checkMatchingFiles(
          db,
          { paths: x.paths, stacks: x.stacks ?? [], matching: x.matching_files },
          { project_id: level.project_id, repository_ids: repositoryIds ?? [] },
          r.remote?.key ?? null,
        );
        const rule = { path_globs: x.paths, stacks: x.stacks, repository_ids: repositoryIds };
        const notes = await checkOverlaps(db, level, rule, null);
        const result = await proposeScope(db, a, level, {
          name: x.name,
          slug: x.slug,
          description: x.description,
          path_globs: x.paths,
          stacks: x.stacks,
          repository_ids: repositoryIds,
          guidelines: x.sections,
          rationale: x.reason,
          context: { remote: r.remote?.key ?? null, matching_files: x.matching_files ?? null },
        });
        const n = x.sections?.length ?? 0;
        const sent = `${n} guideline${n === 1 ? '' : 's'}`;
        const overlap = `${notes.length ? ` ${notes.join(' ')}` : ''}${matched}`;
        if (result.status === 'proposed') {
          return reply(
            `Scope \`${result.proposal.scope_spec?.slug}\` proposed for **${label}** with ${sent} (proposal ${result.proposal.id.slice(0, 8)}).${overlap}`,
            {
              tell: PROPOSED_TELL,
              next: 'it exists once a person approves it. To change or add guidelines before then, call revise_proposal with the whole text: the description, then a "## Heading" line per guideline.',
            },
          );
        }
        const doc = (
          await db.query<{ id: string }>(
            "SELECT id FROM documents WHERE scope_id = $1 AND slug = 'guidelines'",
            [result.scope.id],
          )
        ).rows.at(0);
        const more = doc
          ? `add more rules with add_section(document_id="${doc.id.slice(0, 8)}").`
          : `add rules with propose_document(scope="${result.scope.slug}").`;
        return reply(
          result.proposal
            ? `Scope \`${result.scope.slug}\` approved automatically in **${label}** with ${sent} (proposal ${result.proposal.id.slice(0, 8)}). ${AUTO_APPROVED}${overlap}`
            : `Created scope \`${result.scope.slug}\` in **${label}** with ${sent}.${overlap}`,
          { tell: 'that you created it', next: more },
        );
      }),
  );

  registerTool(
    'update_scope',
    {
      title: 'Update scope',
      description:
        'Correct a scope instead of adding a second one: its name, description, paths, stacks, or the repository it is bound to. ' +
        'Send only what changes; paths and stacks replace the current lists, and with new paths send matching_files (count them with git ls-files). Find the scope with list_scopes. ' +
        'Editors change it right away; otherwise a person approves it in the Inbox. To add rules to it, use add_section with its document id from get_context.',
      inputSchema: {
        scope: z.string().describe('The scope slug from list_scopes, e.g. "angular-frontend"'),
        name: z.string().optional().describe('New name, e.g. "Angular frontend"'),
        description: z
          .string()
          .optional()
          .describe('New description: what this part of the code is, and which rules belong here'),
        paths: z
          .array(z.string())
          .optional()
          .describe('The complete new list of path globs, e.g. ["apps/web/**"]; [] removes them'),
        matching_files: matchingFiles,
        stacks: z
          .array(z.string())
          .optional()
          .describe('The complete new list of stack tags, e.g. ["angular"]; [] removes them'),
        this_repository_only: z
          .boolean()
          .optional()
          .describe(
            'true: bind it to the repository of remote_url only. false: any repository of the project.',
          ),
        reason: z.string().min(1).describe('Why it should change, shown to the reviewer'),
        project: locate.project,
        remote_url: locate.remote_url,
      },
    },
    (x) =>
      run('update_scope', async (db, track) => {
        const r = await resolveProject(db, a, { project: x.project, remote_url: x.remote_url });
        track.projectId = r.project?.id;
        const orgId = r.project?.organization_id ?? a.orgId;
        const scope = await findScope(db, x.scope, r.project?.id ?? null, orgId);
        let repositoryIds: string[] | undefined;
        if (x.this_repository_only === false) repositoryIds = [];
        if (x.this_repository_only) {
          if (!scope.project_id || !r.remote)
            throw new AppError(
              'bad_request',
              'this_repository_only needs a project scope and remote_url.',
            );
          repositoryIds = [await repositoryOf(db, scope.project_id, r.remote.key, scope.name)];
        }
        const paths = x.paths ?? scope.path_globs;
        const stacks = x.stacks ?? scope.stacks;
        if (!paths.length && !stacks.length && !(repositoryIds ?? scope.repository_ids).length)
          throw new AppError(
            'bad_request',
            'A scope needs paths, stacks or a repository, or it never applies. To retire it, call archive_scope.',
          );
        const bound = repositoryIds ?? scope.repository_ids;
        const matched = await checkMatchingFiles(
          db,
          { paths: x.paths, stacks, matching: x.matching_files },
          { project_id: scope.project_id, repository_ids: bound },
          r.remote?.key ?? null,
        );
        // Changed paths, stacks or bindings can make it repeat another scope.
        const notes =
          x.paths || x.stacks || repositoryIds
            ? await checkOverlaps(
                db,
                { organization_id: scope.organization_id, project_id: scope.project_id },
                { path_globs: paths, stacks, repository_ids: bound },
                scope.id,
              )
            : [];
        const result = await changeScope(db, a, scope.id, {
          name: x.name,
          description: x.description,
          path_globs: x.paths,
          stacks: x.stacks,
          repository_ids: repositoryIds,
          rationale: x.reason,
          context: {
            remote: r.remote?.key ?? null,
            ...(x.paths ? { matching_files: x.matching_files ?? null } : {}),
          },
        });
        const overlap = `${notes.length ? ` ${notes.join(' ')}` : ''}${matched}`;
        if (result.status === 'proposed')
          return reply(
            `Proposed changing scope \`${scope.slug}\` (proposal ${result.proposal.id.slice(0, 8)}).${overlap}`,
            {
              tell: PROPOSED_TELL,
              next: 'to adjust it before review, call revise_proposal with its new description.',
            },
          );
        return reply(
          `${result.proposal ? `Approved automatically (proposal ${result.proposal.id.slice(0, 8)}): changed` : 'Changed'} scope \`${result.scope.slug}\`. ${result.proposal ? AUTO_APPROVED : ''}${overlap}`.trim(),
          { tell: 'what you changed in the scope' },
        );
      }),
  );

  registerTool(
    'archive_scope',
    {
      title: 'Archive scope',
      description:
        'Retire a scope that no longer matches any code, or repeats another one. It stops applying and its documents are disabled; a person can restore both in OpenPurpose. ' +
        'Move rules you want to keep elsewhere first, with move_section. Editors archive it right away; otherwise a person approves it in the Inbox. To fix a scope, use update_scope instead.',
      inputSchema: {
        scope: z.string().describe('The scope slug from list_scopes'),
        reason: z
          .string()
          .min(1)
          .describe(
            'Why it should go, shown to the reviewer, e.g. "The folder packages/old was deleted"',
          ),
        project: locate.project,
        remote_url: locate.remote_url,
      },
    },
    (x) =>
      run('archive_scope', async (db, track) => {
        const r = await resolveProject(db, a, { project: x.project, remote_url: x.remote_url });
        track.projectId = r.project?.id;
        const orgId = r.project?.organization_id ?? a.orgId;
        const scope = await findScope(db, x.scope, r.project?.id ?? null, orgId);
        const result = await proposeArchiveScope(db, a, scope.id, {
          rationale: x.reason,
          context: { remote: r.remote?.key ?? null },
        });
        if (result.status === 'proposed')
          return reply(
            `Proposed archiving scope \`${scope.slug}\` (proposal ${result.proposal.id.slice(0, 8)}).`,
            { tell: PROPOSED_TELL },
          );
        return reply(
          `${result.proposal ? `Approved automatically (proposal ${result.proposal.id.slice(0, 8)}): archived` : 'Archived'} scope \`${scope.slug}\`. It no longer applies and its documents are disabled; a person can restore it in OpenPurpose.`,
          { tell: 'that you archived it' },
        );
      }),
  );

  registerTool(
    'update_project',
    {
      title: 'Update project',
      description:
        "Change a project's name, summary or websites. The summary is the one sentence other agents see in project lists and related projects: what the project does and for whom. " +
        'Until someone sets it, it follows the first sentence of the project purpose; send summary "" to make it follow again. ' +
        'Editors change it right away; otherwise a person approves it in the Inbox. The slug stays with people in the web UI. To change the purpose itself, use update_section.',
      inputSchema: {
        project: locate.project,
        remote_url: locate.remote_url,
        name: z.string().optional().describe('New display name'),
        summary: z
          .string()
          .optional()
          .describe(
            'One sentence: what the project does and for whom. "" follows the purpose again.',
          ),
        websites: websitesSchema
          .optional()
          .describe(
            'The complete new list of websites where it runs, e.g. [{"label": "Production", "url": "https://..."}]',
          ),
        reason: z.string().min(1).describe('Why it should change, shown to the reviewer'),
      },
    },
    (x) =>
      run('update_project', async (db, track) => {
        const r = await resolveProject(db, a, { project: x.project, remote_url: x.remote_url });
        if (!r.project)
          throw new AppError(
            'bad_request',
            'No project resolved for this repository; pass project or remote_url.',
          );
        track.projectId = r.project.id;
        const result = await changeProject(db, a, r.project.id, {
          name: x.name,
          summary: x.summary,
          websites: x.websites,
          rationale: x.reason,
          context: { remote: r.remote?.key ?? null },
        });
        if (result.status === 'proposed')
          return reply(
            `Proposed changing project "${r.project.name}" (proposal ${result.proposal.id.slice(0, 8)}).`,
            { tell: PROPOSED_TELL },
          );
        const p = result.project;
        return reply(
          `${result.proposal ? `Approved automatically (proposal ${result.proposal.id.slice(0, 8)}): updated` : 'Updated'} project "${p.name}". Summary: ${p.summary ? `"${p.summary}"` : '(empty)'}${p.summary_auto ? ', following the purpose' : ''}. ${result.proposal ? AUTO_APPROVED : ''}`.trim(),
          { tell: 'what you changed' },
        );
      }),
  );

  registerTool(
    'create_project',
    {
      title: 'Create project',
      description:
        'Create a new project in your organization when the user confirms the repository belongs to a project OpenPurpose does not know yet. Projects created by agents are flagged for review.',
      inputSchema: {
        name: z.string(),
        slug: z.string().optional().describe('Lower-case, dashes; derived from name when omitted'),
        summary: z
          .string()
          .optional()
          .describe(
            'One sentence other agents see in project lists: what it does and for whom. Omitted, it follows the first sentence of the purpose',
          ),
        purpose: z
          .string()
          .describe(
            "What the project does, who uses it and what good looks like, in the user's words",
          ),
        remote_url: z.string().optional().describe('Repository to map to the project'),
      },
    },
    (x) =>
      run('create_project', async (db, track) => {
        const p = await createProject(db, a, {
          name: x.name,
          slug: x.slug,
          purpose: x.purpose,
          summary: x.summary,
          remote_url: x.remote_url,
        });
        track.projectId = p.id;
        return reply(
          `Created project "${p.slug}" in ${a.org(p.organization_id)?.name} (pending review).${x.remote_url ? ' Repository mapped.' : ''}`,
          {
            tell: 'that you created it and that a person reviews new projects',
            next: `write .openpurpose.json with {"project": "${p.slug}"} in the repo root, then call get_context again. To give each part of the code its rules, read get_skill("describe-project").`,
          },
        );
      }),
  );

  return server;
}
