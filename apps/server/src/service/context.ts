import type { Access } from '../auth.js';
import type { Queryable } from '../db.js';
import { matchScopes, mostSpecific, normalizePath, type ScopeMatch } from '../domain/scopes.js';
import { detectStacks, normalizeTags, type Manifest } from '../domain/stacks.js';
import { tryParseRemote } from '../domain/remote.js';
import { documentsAt, listSections } from './content.js';
import { resolveProject, type Resolution } from './projects.js';
import { relatedTo, type Related } from './graph.js';
import { apisOfProjects, type ApiSpecMeta } from './apis.js';
import { findingsNear, type NearbyFindings } from './findings.js';
import { stacksOfOrganization } from './stacks.js';
import { isPlaceholder } from '../domain/summary.js';
import type { Finding } from '@openpurpose/contracts';
import {
  KIND_ORDER,
  type Document,
  type Level,
  type Project,
  type Scope,
  type Section,
  type Website,
} from './types.js';

export interface ContextRequest {
  /** Project slug ("slug" or "org/slug"), e.g. from .openpurpose.json. Wins over remote_url. */
  project?: string | null;
  remote_url?: string | null;
  /** Repo-relative path of the file or folder being worked on. */
  path?: string | null;
  stacks?: string[];
  manifests?: Manifest[];
  /** Scope slugs to include regardless of path/stack matching. */
  scopes?: string[];
  include_learnings?: boolean;
  /** What the agent is about to do, in a line. Sections about it are sent in full. */
  task?: string | null;
  /** Every section in full, instead of first sentences for the general ones. */
  full?: boolean;
}

export type LevelKind =
  'group' | 'group-scope' | 'organization' | 'organization-scope' | 'project' | 'project-scope';

export interface ContextBlock {
  level: LevelKind;
  label: string;
  scope: (Pick<Scope, 'id' | 'slug' | 'name'> & { reason: string }) | null;
  documents: (Pick<Document, 'id' | 'kind' | 'title' | 'mode'> & { sections: ContextSection[] })[];
  /** Documents at this level without sections yet, so an agent can add the first one. */
  empty_documents: Pick<Document, 'id' | 'kind' | 'title' | 'mode'>[];
}

/**
 * shortened: only the first sentence goes to the agent, to stay within the organization's budget.
 * brief: only the first sentence goes to the agent, because it is general background.
 */
export type ContextSection = Section & { shortened?: boolean; brief?: boolean };

export interface ContextBudget {
  /** The organization's limit; null = no limit. */
  max_tokens: number | null;
  /** Estimated size of the markdown sent (characters / 4). */
  tokens: number;
  /** How many sections were cut to their first sentence to fit the budget. */
  shortened: number;
  /** How many general sections were sent as their first sentence only. */
  brief: number;
}

export interface ContextResult {
  /** shown: false while the group has a single organization, so it is just that organization. */
  group: { name: string; shown: boolean };
  organization: { id: string; slug: string; name: string; websites: Website[] } | null;
  project: Project | null;
  resolution: Pick<Resolution, 'via' | 'remote' | 'renamed' | 'suggestions'>;
  path: string;
  stacks: string[];
  /**
   * Names of repository-bound scopes skipped because remote_url was missing or not one of the
   * project's repositories.
   */
  missed_repository_scopes: string[];
  blocks: ContextBlock[];
  /** Where propose_learning will file a learning for this same request by default. */
  learning_target: Level & { label: string };
  /** Projects and terms linked to/from this project with [[wikilinks]]. */
  related: Related[];
  /** API specs of this project and of related projects the agent can read. */
  apis: ContextApi[];
  /** To do and ask-me-later findings around the path; null without a project. */
  findings: NearbyFindings | null;
  /** What is missing in the context, most useful first, each with the call that fills it. */
  gaps: Gap[];
  /** Show each gap with its fix (setting up or describing the project), or only count them. */
  gaps_in_full: boolean;
  budget: ContextBudget;
  markdown: string;
}

export interface Gap {
  /** What is missing, e.g. "The project purpose isn't written yet". */
  what: string;
  /** The call that fills it, e.g. 'update_section(section_id="…") with what the project does'. */
  fix: string;
}

/** Tasks about OpenPurpose itself, which get every gap in full. */
export const SETUP_TASK =
  /\b(openpurpose|init-openpurpose|tidy-context|describe-project|(?:describe|document|onboard|set ?up|tidy|clean ?up|populate)\b.{0,30}\b(?:the|this|our) (?:project|repo(?:sitory)?|context|organi[sz]ation)\b|project (?:summary|purpose|scopes)\b)/i;

export interface ContextApi extends ApiSpecMeta {
  /** "org/slug" of the project the API belongs to. */
  project_ref: string;
  project_name: string;
  relation: 'this' | 'uses' | 'used_by';
}

function byKind(a: Document, b: Document): number {
  return (
    KIND_ORDER[a.kind] - KIND_ORDER[b.kind] ||
    a.position - b.position ||
    a.title.localeCompare(b.title)
  );
}

const SCOPE_COLS = `id, organization_id, project_id, slug, name, description, path_globs, stacks, position,
  ARRAY(SELECT sr.repository_id FROM scope_repositories sr WHERE sr.scope_id = scopes.id) AS repository_ids,
  ARRAY(SELECT x.old_slug FROM slug_aliases x WHERE x.scope_id = scopes.id) AS aliases`;

async function scopesAt(
  db: Queryable,
  organizationId: string | null,
  projectId: string | null,
): Promise<Scope[]> {
  const { rows } = await db.query<Scope>(
    `SELECT ${SCOPE_COLS} FROM scopes WHERE organization_id IS NOT DISTINCT FROM $1 AND project_id IS NOT DISTINCT FROM $2
        AND archived_at IS NULL
      ORDER BY position, name`,
    [organizationId, projectId],
  );
  return rows;
}

async function orgWebsites(db: Queryable, orgId: string): Promise<Website[]> {
  const { rows } = await db.query<{ websites: Website[] }>(
    'SELECT websites FROM organizations WHERE id = $1',
    [orgId],
  );
  return rows[0]?.websites ?? [];
}

/** The project's repository the agent is working in, when its remote is one of them. */
async function repositoryOf(
  db: Queryable,
  projectId: string,
  remoteUrl: string | null | undefined,
): Promise<{ id: string; key: string } | null> {
  const remote = tryParseRemote(remoteUrl);
  if (!remote) return null;
  const { rows } = await db.query<{ id: string; key: string }>(
    'SELECT id, remote_key AS key FROM repositories WHERE project_id = $1 AND remote_key = $2',
    [projectId, remote.key],
  );
  return rows[0] ?? null;
}

export interface Matches {
  stacks: string[];
  groupMatches: ScopeMatch<Scope>[];
  orgMatches: ScopeMatch<Scope>[];
  projectMatches: ScopeMatch<Scope>[];
  /**
   * Scopes bound to repositories that could not apply because the agent's repository is unknown.
   */
  missedRepoScopes: string[];
  target: Level & { label: string };
}

/**
 * Which scopes apply, and where a learning made here belongs by default:
 * the narrowest level the work happened in (project scope, then project,
 * then organization scope, then organization). Group-wide scopes are only the
 * default outside any organization; reviewers promote learnings to the group.
 */
export async function resolveTarget(
  db: Queryable,
  a: Access,
  orgId: string | null,
  project: Project | null,
  req: Pick<ContextRequest, 'remote_url' | 'path' | 'stacks' | 'manifests' | 'scopes'>,
): Promise<Matches> {
  const stacks = normalizeTags([...(req.stacks ?? []), ...detectStacks(req.manifests ?? [])]);
  const input = { path: req.path, stacks, explicit: req.scopes };
  const groupMatches = matchScopes(await scopesAt(db, null, null), input);
  const orgMatches = orgId ? matchScopes(await scopesAt(db, orgId, null), input) : [];
  const repository = project ? await repositoryOf(db, project.id, req.remote_url) : null;
  const projectScopes = project ? await scopesAt(db, project.organization_id, project.id) : [];
  const projectMatches = matchScopes(projectScopes, { ...input, repository });
  const missedRepoScopes = repository
    ? []
    : projectScopes.filter((s) => s.repository_ids.length).map((s) => s.name);
  const org = a.org(orgId);
  const prefix = org ? `${org.name} › ` : '';
  let target: Level & { label: string };
  const bestProject = mostSpecific(projectMatches);
  const bestOrg = mostSpecific(orgMatches);
  const bestGroup = mostSpecific(groupMatches);
  if (project && bestProject) {
    target = {
      organization_id: project.organization_id,
      project_id: project.id,
      scope_id: bestProject.id,
      label: `${prefix}${project.name} › ${bestProject.name}`,
    };
  } else if (project) {
    target = {
      organization_id: project.organization_id,
      project_id: project.id,
      scope_id: null,
      label: `${prefix}${project.name}`,
    };
  } else if (org && bestOrg) {
    target = {
      organization_id: org.id,
      project_id: null,
      scope_id: bestOrg.id,
      label: `${org.name} › ${bestOrg.name}`,
    };
  } else if (org) {
    target = { organization_id: org.id, project_id: null, scope_id: null, label: org.name };
  } else if (bestGroup) {
    target = {
      organization_id: null,
      project_id: null,
      scope_id: bestGroup.id,
      label: `${a.group.name} › ${bestGroup.name}`,
    };
  } else {
    target = { organization_id: null, project_id: null, scope_id: null, label: a.group.name };
  }
  return { stacks, groupMatches, orgMatches, projectMatches, missedRepoScopes, target };
}

export async function buildContext(
  db: Queryable,
  a: Access,
  req: ContextRequest,
): Promise<ContextResult> {
  const resolution = await resolveProject(db, a, {
    project: req.project,
    remote_url: req.remote_url,
  });
  const project = resolution.project;
  const orgId = project?.organization_id ?? a.orgId;
  if (orgId) a.requireRead(orgId);
  const org = a.org(orgId);
  const { stacks, groupMatches, orgMatches, projectMatches, missedRepoScopes, target } =
    await resolveTarget(db, a, orgId, project, req);

  interface L { level: Level; kind: LevelKind; label: string; match: ScopeMatch<Scope> | null }
  const g = a.group.name;
  const levels: L[] = [
    {
      level: { organization_id: null, project_id: null, scope_id: null },
      kind: 'group',
      label: g,
      match: null,
    },
    ...groupMatches.map((m) => ({
      level: { organization_id: null, project_id: null, scope_id: m.scope.id },
      kind: 'group-scope' as const,
      label: `${g} › ${m.scope.name}`,
      match: m,
    })),
  ];
  if (org) {
    levels.push({
      level: { organization_id: org.id, project_id: null, scope_id: null },
      kind: 'organization',
      label: org.name,
      match: null,
    });
    for (const m of orgMatches) {
      levels.push({
        level: { organization_id: org.id, project_id: null, scope_id: m.scope.id },
        kind: 'organization-scope',
        label: `${org.name} › ${m.scope.name}`,
        match: m,
      });
    }
  }
  if (project) {
    levels.push({
      level: { organization_id: project.organization_id, project_id: project.id, scope_id: null },
      kind: 'project',
      label: project.name,
      match: null,
    });
    for (const m of projectMatches) {
      levels.push({
        level: {
          organization_id: project.organization_id,
          project_id: project.id,
          scope_id: m.scope.id,
        },
        kind: 'project-scope',
        label: `${project.name} › ${m.scope.name}`,
        match: m,
      });
    }
  }

  const includeLearnings = req.include_learnings ?? true;
  const keepDoc = (d: Document) => includeLearnings || d.kind !== 'learnings';
  const docsPerLevel: Document[][] = [];
  for (const l of levels) docsPerLevel.push(await documentsAt(db, l.level, { forAgents: true }));
  const sections = await listSections(
    db,
    docsPerLevel
      .flat()
      .filter(keepDoc)
      .map((d) => d.id),
  );
  const sectionsByDoc = new Map<string, Section[]>();
  for (const s of sections)
    sectionsByDoc.set(s.document_id, [...(sectionsByDoc.get(s.document_id) ?? []), s]);

  const brief = (d: Document) => ({ id: d.id, kind: d.kind, title: d.title, mode: d.mode });
  const blocks: ContextBlock[] = levels.map((l, i) => ({
    level: l.kind,
    label: l.label,
    scope: l.match
      ? {
          id: l.match.scope.id,
          slug: l.match.scope.slug,
          name: l.match.scope.name,
          reason: l.match.reason,
        }
      : null,
    documents: docsPerLevel[i]
      .filter(keepDoc)
      .sort(byKind)
      .map((d) => ({
        id: d.id,
        kind: d.kind,
        title: d.title,
        mode: d.mode,
        sections: sectionsByDoc.get(d.id) ?? [],
      }))
      .filter((d) => d.sections.length > 0),
    empty_documents: docsPerLevel[i]
      .filter((d) => keepDoc(d) && !sectionsByDoc.has(d.id))
      .sort(byKind)
      .map(brief),
  }));

  const result: Omit<ContextResult, 'markdown'> = {
    group: { name: g, shown: a.orgs.length > 1 },
    organization: org
      ? { id: org.id, slug: org.slug, name: org.name, websites: await orgWebsites(db, org.id) }
      : null,
    project,
    resolution: {
      via: resolution.via,
      remote: resolution.remote,
      renamed: resolution.renamed,
      suggestions: resolution.suggestions,
    },
    path: normalizePath(req.path),
    stacks,
    missed_repository_scopes: missedRepoScopes,
    blocks,
    learning_target: target,
    related: [],
    apis: [],
    findings: null,
    gaps: [],
    gaps_in_full: !normalizePath(req.path) || normalizePath(req.path) === '.' || SETUP_TASK.test(req.task ?? ''),
    budget: { max_tokens: null, tokens: 0, shortened: 0, brief: 0 },
  };
  result.gaps = await findGaps(db, result, req);
  if (!req.full) result.budget.brief = briefGeneral(blocks, req.task);
  if (project) {
    result.related = await relatedTo(db, a, project.id);
    const relatedProjects = result.related.filter(
      (r) => r.node.type === 'project' && r.node.project_id && !r.node.restricted,
    );
    const ids = [project.id, ...relatedProjects.flatMap((r) => r.node.project_id ?? [])];
    const specs = await apisOfProjects(db, a, [...new Set(ids)]);
    result.apis = specs.map((s) => {
      const rel = relatedProjects.find((r) => r.node.project_id === s.project_id);
      const own = s.project_id === project.id;
      const orgSlug = a.org(s.organization_id)?.slug ?? '?';
      return {
        ...s,
        project_ref: own ? `${orgSlug}/${project.slug}` : `${orgSlug}/${rel?.node.slug ?? '?'}`,
        project_name: own ? project.name : (rel?.node.label ?? ''),
        relation: own ? 'this' : (rel?.direction ?? 'uses'),
      };
    });
    result.findings = await findingsNear(db, a, project.id, req.path, resolution.remote?.key);
  }
  // Once the group has several organizations it sets the budget; until then the organization does.
  const { rows } =
    result.group.shown || !org
      ? await db.query<{ max: number | null }>(
          'SELECT context_max_tokens AS max FROM groups WHERE id = $1',
          [a.group.id],
        )
      : await db.query<{ max: number | null }>(
          'SELECT context_max_tokens AS max FROM organizations WHERE id = $1',
          [org.id],
        );
  return compact(result, rows.at(0)?.max ?? null);
}

/**
 * What the agent could fill in for this project, most useful first: the purpose and summary other
 * agents read first, then missing documents, a folder with its own manifest and no scope, stacks
 * several projects share without an organization scope, and empty documents.
 */
async function findGaps(
  db: Queryable,
  ctx: Omit<ContextResult, 'markdown'>,
  req: ContextRequest,
): Promise<Gap[]> {
  const { project } = ctx;
  if (!project) return [];
  const gaps: Gap[] = [];
  const id = (x: { id: string }) => x.id.slice(0, 8);
  const own = ctx.blocks.find((b) => b.level === 'project');
  const docs = own?.documents ?? [];
  const empty = own?.empty_documents ?? [];
  const purpose = docs.find((d) => d.kind === 'purpose');
  const first = purpose?.sections.at(0);
  const unwritten = !first || isPlaceholder(first.body);
  if (first && unwritten)
    gaps.push({
      what: "The project purpose isn't written yet",
      fix: `\`update_section(section_id="${id(first)}")\` with what ${project.name} does, who uses it and what good looks like, from the README and the code; check it with the user`,
    });
  else if (!first) {
    const doc = empty.find((d) => d.kind === 'purpose');
    gaps.push({
      what: 'The project has no purpose',
      fix: doc
        ? `\`add_section(document_id="${id(doc)}")\` with what ${project.name} does, who uses it and what good looks like`
        : '`propose_document(kind="purpose")` with what the project does, who uses it and what good looks like',
    });
  }
  if (!project.summary.trim())
    gaps.push({
      what: 'The project has no summary, which other agents see in project lists',
      fix: unwritten
        ? 'it follows the first sentence of the purpose once that is written, or set one with `update_project(summary="…")`'
        : '`update_project(summary="…")`: one sentence on what it does and for whom',
    });
  for (const [kind, title, what] of [
    ['business_logic', 'Business logic', 'the domain rules: states, limits, who may do what'],
    ['glossary', 'Glossary', 'one section per term the code and the team use in a special way'],
  ] as const)
    if (!docs.some((d) => d.kind === kind) && !empty.some((d) => d.kind === kind))
      gaps.push({
        what: `No ${title} yet`,
        fix: `\`propose_document(kind="${kind}", title="${title}")\` with ${what}, as you find them in the code`,
      });
  // A folder with its own manifest usually has rules of its own.
  const scoped = ctx.blocks.some((b) => b.level === 'project-scope' || b.level === 'organization-scope');
  const folder = (req.manifests ?? [])
    .map((m) => normalizePath(m.path).split('/').slice(0, -1).join('/'))
    .find(Boolean);
  if (folder && !scoped)
    gaps.push({
      what: `No scope covers \`${folder}/\`, which has its own manifest`,
      fix: `\`create_scope(paths=["${folder}/**"])\` with the rules that hold there and not elsewhere; check \`list_scopes\` first`,
    });
  if (ctx.organization && ctx.stacks.length) {
    const shared = (await stacksOfOrganization(db, ctx.organization.id)).filter(
      (s) => ctx.stacks.includes(s.stack) && s.projects.length > 1 && !s.scopes.length,
    );
    for (const s of shared)
      gaps.push({
        what: `${s.projects.length} projects use ${s.stack} and no organization scope covers it`,
        fix: `read two of them with \`get_context(project=…)\`, then \`create_scope(level="organization", stacks=["${s.stack}"])\` with the rules they share`,
      });
  }
  for (const b of ctx.blocks)
    if (!(b.scope && b.documents.length === 0))
      for (const d of b.empty_documents) {
        // An empty purpose already has its own gap above.
        if (b === own && d.kind === 'purpose') continue;
        gaps.push({
          what: `${b.label}: ${d.title} \`[d:${id(d)} · ${d.mode}]\` is empty`,
          fix: `\`add_section(document_id="${id(d)}")\` with its first section`,
        });
      }
  return gaps;
}

const estimateTokens = (text: string) => Math.ceil(text.length / 4);

/**
 * Rules for the code at hand reach the agent in full: guidelines and learnings of the project and
 * of the scopes that matched. Everything else is background (purpose, business logic, glossary,
 * reference, and whatever applies to the whole organization or workspace) and goes as its first
 * sentence, which the agent reads in full when it matters.
 */
function isRuleForThisCode(level: LevelKind, kind: Document['kind']): boolean {
  return (
    (kind === 'guidelines' || kind === 'learnings') && level !== 'group' && level !== 'organization'
  );
}

/** A background section is shortened only when that saves at least this many characters. */
const BRIEF_MIN_SAVING = 200;

/** How many background sections that match the task best are sent in full anyway. */
const TASK_MATCHES = 5;

/** Words that say nothing about what a task touches. */
const TASK_STOPWORDS = new Set(
  (
    'the and for with from into onto that this these those then than when what which where who ' +
    'how why are was were will would should could can not but all any some our your their its ' +
    'add change changes fix make update remove delete use using new old please want need just ' +
    'also only one two get set put let able like more less via per'
  ).split(' '),
);

/** The words of a task to look for, lower-cased, at least three letters. */
export function taskTerms(task: string | null | undefined): string[] {
  const words = (task ?? '').toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? [];
  return [...new Set(words.filter((w) => !TASK_STOPWORDS.has(w)))].slice(0, 12);
}

/**
 * How well a section matches the task: each word found at the start of a word in the heading
 * counts 2, in the body 1. "colour" also finds "colours"; it doesn't find "color".
 */
export function taskScore(s: Pick<Section, 'heading' | 'body'>, terms: string[]): number {
  if (!terms.length) return 0;
  const words = (t: string) => t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const heading = words(s.heading);
  const body = words(s.body);
  let score = 0;
  for (const term of terms) {
    if (heading.some((w) => w.startsWith(term))) score += 2;
    else if (body.some((w) => w.startsWith(term))) score += 1;
  }
  return score;
}

/**
 * Marks background sections brief, except the few that match the task best, and returns how many
 * it marked. Pinned sections, and those barely longer than their first sentence, stay whole.
 */
export function briefGeneral(blocks: ContextBlock[], task: string | null | undefined): number {
  const terms = taskTerms(task);
  const background = blocks.flatMap((b) =>
    b.documents
      .filter((d) => !isRuleForThisCode(b.level, d.kind))
      .flatMap((d) =>
        d.sections.filter(
          (s) => !s.pinned && s.body.trim().length - excerpt(s).length >= BRIEF_MIN_SAVING,
        ),
      ),
  );
  const matching = new Set(
    background
      .map((s) => ({ s, score: taskScore(s, terms) }))
      .filter((x) => x.score > 0)
      .sort((x, y) => y.score - x.score)
      .slice(0, TASK_MATCHES)
      .map((x) => x.s),
  );
  let n = 0;
  for (const s of background) {
    if (matching.has(s)) continue;
    s.brief = true;
    n++;
  }
  return n;
}

/** Which kinds of document give way first inside one level. */
const SHORTEN_ORDER: Record<Document['kind'], number> = {
  learnings: 0,
  reference: 1,
  glossary: 2,
  guidelines: 3,
  business_logic: 4,
  purpose: 5,
};

/**
 * Keep the context within `maxTokens` by cutting sections to their first
 * sentence: the most general level first (group, then organization, project,
 * scopes), and inside a level learnings and reference before purpose, longest
 * first. The most specific rules are the last to go. Sections keep their full
 * body in the result; only the markdown shows the excerpt.
 */
export function compact(
  ctx: Omit<ContextResult, 'markdown'>,
  maxTokens: number | null,
): ContextResult {
  let markdown = renderMarkdown(ctx);
  let tokens = estimateTokens(markdown);
  if (maxTokens !== null && tokens > maxTokens) {
    const candidates = ctx.blocks
      .flatMap((b, level) =>
        b.documents.flatMap((d) => d.sections.map((s) => ({ s, level, kind: d.kind }))),
      )
      .sort(
        (x, y) =>
          x.level - y.level ||
          SHORTEN_ORDER[x.kind] - SHORTEN_ORDER[y.kind] ||
          y.s.body.length - x.s.body.length,
      );
    // The notice about shortened sections costs a little too.
    let estimate = tokens + estimateTokens(shortenedNotice(candidates.length, maxTokens));
    for (const { s } of candidates) {
      if (estimate <= maxTokens) break;
      if (s.brief || s.pinned) continue;
      const saved = s.body.trim().length - excerpt(s).length;
      if (saved <= 0) continue;
      s.shortened = true;
      estimate -= saved / 4;
    }
    const shortened = candidates.filter((c) => c.s.shortened).length;
    ctx.budget = { ...ctx.budget, max_tokens: maxTokens, tokens: 0, shortened };
    markdown = renderMarkdown(ctx);
    tokens = estimateTokens(markdown);
  }
  ctx.budget = { ...ctx.budget, max_tokens: maxTokens, tokens };
  return { ...ctx, markdown };
}

const EXCERPT_CHARS = 200;

/** The first sentence of a section, as plain text, and how to read the rest. */
export function excerpt(s: Pick<Section, 'id' | 'body'>): string {
  const lines = s.body.trim().split('\n');
  const prose: string[] = [];
  let inFence = false;
  for (const raw of lines) {
    const line = raw.trim();
    if (line.startsWith('```')) {
      inFence = !inFence;
      continue;
    }
    if (inFence || /^(#+|\||>\s*$|---+$)/.test(line)) continue;
    if (!line) {
      if (prose.length) break;
      continue;
    }
    prose.push(line.replace(/^(?:[-*+]|\d+[.)]|>)\s+/, ''));
  }
  const paragraph = prose.join(' ');
  // A sentence ends before a capital, so "e.g. 100" doesn't end it.
  const sentence = (/^.+?[.!?](?=\s+[\p{Lu}"'(\[*_`]|$)/u.exec(paragraph))?.[0] ?? paragraph;
  let lead = sentence;
  if (lead.length > EXCERPT_CHARS) {
    const cut = lead.slice(0, EXCERPT_CHARS);
    lead = cut.slice(
      0,
      cut.lastIndexOf(' ') > EXCERPT_CHARS / 2 ? cut.lastIndexOf(' ') : EXCERPT_CHARS,
    );
  }
  const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
  const rest = Math.max(words(s.body) - words(lead), 0);
  const more = `_(${rest} more word${rest === 1 ? '' : 's'}: \`read_section s:${shortId(s.id)}\`)_`;
  return lead ? `${lead} … ${more}` : more;
}

function shortenedNotice(count: number, maxTokens: number): string {
  return (
    `> **${count} section${count === 1 ? ' is' : 's are'} shortened** to fit the context budget (~${maxTokens.toLocaleString('en-US')} tokens). ` +
    'The most general ones were shortened first. When one looks relevant to your task, read it in full with `read_section`.'
  );
}

const shortId = (id: string) => id.slice(0, 8);

export function renderMarkdown(ctx: Omit<ContextResult, 'markdown'>): string {
  const out: string[] = [];
  out.push('# Context from OpenPurpose');
  const projectLine = ctx.project
    ? `**${ctx.project.name}** (\`${ctx.organization ? ctx.organization.slug + '/' : ''}${ctx.project.slug}\`, found via ${ctx.resolution.via === 'project' ? 'project name' : 'git remote'})`
    : '_none resolved_';
  out.push('');
  if (ctx.group.shown) out.push(`- Workspace: **${ctx.group.name}**`);
  out.push(
    `- Organization: ${ctx.organization ? `**${ctx.organization.name}**` : '_none_'}`,
    `- Project: ${projectLine}`,
  );
  if (ctx.project)
    out.push(
      `- Summary: ${ctx.project.summary ? ctx.project.summary : '_none yet_'}${ctx.project.summary_auto && ctx.project.summary ? ' (from the purpose)' : ''}`,
    );
  if (ctx.path || ctx.stacks.length) {
    out.push(
      `- Path: ${ctx.path ? '`' + ctx.path + '`' : '_repo root_'}`,
      `- Stacks: ${ctx.stacks.length ? ctx.stacks.join(', ') : '_none given_'}`,
    );
    // Sending these back is a few words; sending the manifest again is the whole file.
    if (ctx.stacks.length)
      out.push(
        `  Pass \`stacks: ${JSON.stringify(ctx.stacks)}\` to later calls for this path instead of manifests.`,
      );
  }
  const scoped = ctx.blocks.filter((b) => b.scope);
  out.push(
    `- Scopes applied: ${scoped.length ? scoped.map((b) => `${b.label} (${b.scope?.reason ?? ''})`).join('; ') : '_none_'}`,
  );
  out.push('');

  if (ctx.resolution.renamed) {
    const { asked, current } = ctx.resolution.renamed;
    out.push(
      `> **\`${asked}\` is an old slug of this project.** Use \`${current}\` from now on. If \`.openpurpose.json\` in this repository still says \`${asked}\`, update it (ask the user first if you can't edit files).`,
    );
    out.push('');
  }

  if (ctx.project && ctx.missed_repository_scopes.length) {
    const names = ctx.missed_repository_scopes.map((n) => `"${n}"`).join(', ');
    out.push(
      ctx.resolution.remote
        ? `> **This repository (\`${ctx.resolution.remote.key}\`) is not one of ${ctx.project.name}'s repositories**, so its repository scopes (${names}) were left out. If it belongs to the project, ask the user and call \`register_repository\`.`
        : `> **Repository scopes left out: ${names}.** They only apply inside specific repositories. Call \`get_context\` again with \`remote_url\` (\`git remote get-url origin\`).`,
    );
    out.push('');
  }

  // A scope that applies but holds no rules does nothing for agents: say where its rules go.
  const emptyScopes = ctx.blocks.filter((b) => b.scope && b.documents.length === 0);
  for (const b of emptyScopes) {
    const doc =
      b.empty_documents.find((d) => d.kind === 'guidelines') ?? b.empty_documents.at(0);
    out.push(
      `> **${b.label} applies here (${b.scope?.reason ?? ''}) but has no rules yet.** ` +
      (doc
        ? `When you learn what holds in this part of the code, add it with \`add_section\` to ${doc.title} \`[d:${shortId(doc.id)}]\`.`
        : `When you learn what holds in this part of the code, add it with \`propose_document\` (scope "${b.scope?.slug ?? ''}").`),
    );
  }
  if (emptyScopes.length) out.push('');

  if (ctx.gaps.length && !ctx.gaps_in_full) {
    const names = ctx.gaps.slice(0, 3).map((g) => g.what.replace(/ `\[d:[^`]*`/, ''));
    out.push(
      `> **${ctx.gaps.length} gap${ctx.gaps.length === 1 ? '' : 's'} you could fill in OpenPurpose** (${names.join('; ')}${ctx.gaps.length > 3 ? '; …' : ''}). Not part of your task: when the user asks to set up or describe the project, call \`get_context\` with \`path: "."\` to see how.`,
      '',
    );
  }

  if (!ctx.project) {
    const wide = ctx.organization
      ? ctx.group.shown
        ? 'workspace and organization'
        : 'organization'
      : 'workspace';
    out.push(
      `> **No project found for this repository.** Only ${wide}-wide context is included below.`,
    );
    if (ctx.resolution.suggestions.length) {
      out.push(
        `> Possible matches: ${ctx.resolution.suggestions.map((s) => `\`${s.organization_slug}/${s.slug}\` (${s.name})`).join(', ')}.`,
      );
    }
    out.push(
      '> Ask the user which project this is, then call `register_repository` (existing project) or `create_project` (new one) and fetch context again.',
    );
    out.push('');
  }

  out.push(
    `How to read this: general rules come first (${ctx.group.shown ? 'workspace, then organization' : 'organization'}), specific ones last (project, then the part of the code you are in). When two rules conflict, the more specific one wins.`,
  );
  out.push('');
  out.push(
    'Each section has a marker `[s:<id> · <mode>]`. **locked**: read-only for you. **propose**: your edits become proposals a person approves. **open**: you may edit directly.',
  );
  if (ctx.blocks.some((b) => b.documents.some((d) => d.sections.some((x) => x.pinned))))
    out.push('**pinned** sections always apply, whatever your task.');
  out.push(
    'Each document has a marker `[d:<id> · <mode>]`: pass the id to `add_section` to add a section to it. When a document is missing (a glossary, the business logic, ...), propose one with `propose_document`.',
  );
  if (ctx.budget.brief)
    out.push(
      '',
      `> **${ctx.budget.brief} background section${ctx.budget.brief === 1 ? ' shows' : 's show'} only the first sentence**: purpose, business logic, glossary, reference, and what applies to the whole ${ctx.group.shown ? 'workspace or organization' : 'organization'}. ` +
      'Rules for this code are in full. When a section bears on your task, read it with `read_section`; pass `task` to get the ones about it in full.',
    );
  if (ctx.budget.shortened && ctx.budget.max_tokens !== null)
    out.push('', shortenedNotice(ctx.budget.shortened, ctx.budget.max_tokens));

  let any = false;
  for (const block of ctx.blocks) {
    if (block.documents.length === 0) continue;
    any = true;
    out.push('', '---', '', `## ${block.label}`);
    for (const doc of block.documents) {
      out.push('', `### ${doc.title}  \`[d:${shortId(doc.id)} · ${doc.mode}]\``);
      for (const s of doc.sections) {
        out.push(
          '',
          `#### ${s.heading}  \`[s:${shortId(s.id)} · ${s.mode}${s.pinned ? ' · pinned' : ''}]\``,
          '',
          s.shortened || s.brief ? excerpt(s) : s.body.trim() || '_(empty)_',
        );
      }
    }
  }
  if (!any) out.push('', '_No guidelines have been written for this context yet._');

  if (ctx.gaps.length && ctx.gaps_in_full) {
    out.push('', '---', '', '## Gaps you can fill');
    out.push(
      'What is missing, most useful first. Fill them when the user asks you to set up or describe the project, or when your task taught you the answer. Say in one line what you filled.',
      '',
      ...ctx.gaps.map((g, i) => `${i + 1}. **${g.what}.** Fix: ${g.fix}.`),
    );
  }

  if (ctx.related.length) {
    out.push('', '---', '', '## Related projects and terms');
    out.push('Linked with [[wikilinks]] in documents, in either direction.');
    out.push(
      'Call `get_related` or `get_context` with one of these projects if your task touches it.',
    );
    const line = (r: Related) => {
      const where =
        r.node.organization_slug && r.node.organization_id !== ctx.organization?.id
          ? `${r.node.organization_slug}/`
          : '';
      const name =
        r.node.type === 'project'
          ? `**${r.node.label}** (\`${where}${r.node.slug}\`)`
          : `term **${r.node.label}**`;
      const refs = r.refs
        .slice(0, 2)
        .map((x) => `"${x.heading}"`)
        .join(', ');
      const about = r.node.restricted
        ? " — in an organization you can't read"
        : r.node.summary
          ? ` — ${r.node.summary}`
          : '';
      return `- ${name}${about}${refs ? ` · via ${refs}` : ''}`;
    };
    const uses = ctx.related.filter((r) => r.direction === 'uses');
    const usedBy = ctx.related.filter((r) => r.direction === 'used_by');
    if (uses.length) out.push('', 'This project uses / refers to:', ...uses.map(line));
    if (usedBy.length) out.push('', 'Referenced by:', ...usedBy.map(line));
  }
  const websites = [
    ...(ctx.organization?.websites ?? []).map((w) => ({ ...w, owner: ctx.organization?.name })),
    ...(ctx.project?.websites ?? []).map((w) => ({ ...w, owner: ctx.project?.name })),
  ];
  if (websites.length) {
    out.push('', '---', '', '## Websites');
    out.push('Where the organization and project run, as people labelled them.', '');
    for (const w of websites)
      out.push(`- ${w.label ? `**${w.label}** (${w.owner})` : w.owner}: ${w.url}`);
  }
  if (ctx.apis.length) {
    out.push('', '---', '', '## APIs');
    out.push(
      'OpenAPI/Swagger specs people attached to projects. Use `get_api` for endpoints and DTOs instead of guessing request and response shapes.',
    );
    const line = (s: ContextApi) =>
      `- **${s.name}**${s.version ? ` ${s.version}` : ''} (${s.spec_version}, ${s.endpoint_count} endpoints, ${s.schema_count} schemas): \`get_api project="${s.project_ref}"${s.name !== s.title ? ` api="${s.name}"` : ''}\``;
    const own = ctx.apis.filter((s) => s.relation === 'this');
    const uses = ctx.apis.filter((s) => s.relation === 'uses');
    const usedBy = ctx.apis.filter((s) => s.relation === 'used_by');
    if (own.length) out.push('', 'This project:', ...own.map(line));
    if (uses.length)
      out.push(
        '',
        'Projects this one uses:',
        ...uses.map((s) => line(s).replace('- **', `- ${s.project_name}: **`)),
      );
    if (usedBy.length)
      out.push(
        '',
        'Projects that use this one:',
        ...usedBy.map((s) => line(s).replace('- **', `- ${s.project_name}: **`)),
      );
  }
  const nearby = ctx.findings;
  if (nearby && (nearby.todo.length || nearby.ask_later.length)) {
    const where = ctx.path ? `around \`${ctx.path}\`` : 'in this project';
    out.push('', '---', '', '## Known findings here');
    out.push(`Problems agents found ${where} that nobody has fixed yet. Don't report them again.`);
    const line = (f: Finding) =>
      `- \`${shortId(f.id)}\` **${f.title}** in \`${f.file}${f.line_start ? `:${f.line_start}${f.line_end && f.line_end !== f.line_start ? `-${f.line_end}` : ''}` : ''}\``;
    if (nearby.ask_later.length) {
      out.push(
        '',
        "Ask the user about these when your work touches them. A person must decide first, so don't fix them on your own:",
        ...nearby.ask_later.map(line),
      );
    }
    if (nearby.todo.length) {
      out.push(
        '',
        'To do. Fix one only if the user asks, then call `resolve_finding`:',
        ...nearby.todo.map(line),
      );
    }
    out.push(
      '',
      `Read the problem and the proposed fix with \`list_findings\`${nearby.more ? ` (${nearby.more} more not listed)` : ''}.`,
    );
  }
  out.push(
    '',
    '---',
    '',
    `If the user corrects you in a way that should apply next time, call \`propose_learning\`. It will be filed under **${ctx.learning_target.label}** unless you pass a different scope.`,
  );
  return out.join('\n');
}
