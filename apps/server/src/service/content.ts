import type { Access } from '../auth.js';
import type { Db, Queryable } from '../db.js';
import { tx } from '../db.js';
import { AppError, badRequest, mapPgError, notFound } from '../errors.js';
import { normalizePath } from '../domain/scopes.js';
import { normalizeTags } from '../domain/stacks.js';
import { slugify } from '../domain/remote.js';
import { extractLinks } from '../domain/links.js';
import type { SectionDraft } from '../domain/document-body.js';
import { summaryFrom } from '../domain/summary.js';
import {
  type DocumentActivity,
  type DocumentReadRow,
  lastReadSql,
  TRACKING_SINCE_SQL,
  withActivity,
} from './activity.js';
import { claimSlug } from './aliases.js';
import type {
  DocKind,
  Document,
  EditMode,
  Level,
  Scope,
  Section,
  SectionVersion,
} from './types.js';
import { DOC_KINDS, EDIT_MODES } from './types.js';

export function assertMode(mode: string | undefined): EditMode | undefined {
  if (mode === undefined) return undefined;
  if (!EDIT_MODES.includes(mode as EditMode))
    throw badRequest(`mode must be one of ${EDIT_MODES.join(', ')}`);
  return mode as EditMode;
}

export function assertKind(kind: string): DocKind {
  if (!DOC_KINDS.includes(kind as DocKind))
    throw badRequest(`kind must be one of ${DOC_KINDS.join(', ')}`);
  return kind as DocKind;
}

async function wrap<T>(p: Promise<T>): Promise<T> {
  try {
    return await p;
  } catch (err) {
    throw mapPgError(err);
  }
}

const isUuid = (s: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(s);

/**
 * Fill in the parent levels: a scope implies its project and organization, a
 * project implies its organization. Everything null = group-wide.
 */
export async function resolveLevel(db: Queryable, level: Partial<Level>): Promise<Level> {
  if (level.scope_id) {
    const { rows } = await db.query<Scope>(
      'SELECT id, organization_id, project_id FROM scopes WHERE id = $1',
      [level.scope_id],
    );
    const s = rows.at(0);
    if (!s) throw notFound('Scope');
    if (level.project_id && level.project_id !== s.project_id)
      throw badRequest('scope_id does not belong to project_id');
    if (level.organization_id && level.organization_id !== s.organization_id)
      throw badRequest('scope_id does not belong to organization_id');
    return { organization_id: s.organization_id, project_id: s.project_id, scope_id: s.id };
  }
  if (level.project_id) {
    const { rows } = await db.query<{ organization_id: string }>(
      'SELECT organization_id FROM projects WHERE id = $1',
      [level.project_id],
    );
    if (!rows[0]) throw notFound('Project');
    if (level.organization_id && level.organization_id !== rows[0].organization_id)
      throw badRequest('project_id does not belong to organization_id');
    return {
      organization_id: rows[0].organization_id,
      project_id: level.project_id,
      scope_id: null,
    };
  }
  if (level.organization_id) {
    const { rowCount } = await db.query('SELECT 1 FROM organizations WHERE id = $1', [
      level.organization_id,
    ]);
    if (!rowCount) throw notFound('Organization');
  }
  return { organization_id: level.organization_id ?? null, project_id: null, scope_id: null };
}

// ───────────────────────────── scopes ─────────────────────────────

export interface ScopeInput {
  slug?: string;
  name: string;
  description?: string;
  path_globs?: string[];
  stacks?: string[];
  /** Repositories of the scope's project it is bound to. */
  repository_ids?: string[];
  position?: number;
  /** Take the slug even if it is another scope's old slug. */
  take_alias?: boolean;
  /** First sections of its Guidelines document. */
  guidelines?: SectionDraft[];
}

export const SCOPE_COLS = `id, organization_id, project_id, slug, name, description, path_globs, stacks, position, archived_at,
  ARRAY(SELECT sr.repository_id FROM scope_repositories sr WHERE sr.scope_id = scopes.id ORDER BY sr.created_at) AS repository_ids`;

export function cleanGlobs(globs: string[] | undefined): string[] {
  return [...new Set((globs ?? []).map(normalizePath).filter(Boolean))];
}

async function bindRepositories(
  c: Queryable,
  scope: Scope,
  ids: string[] | undefined,
): Promise<Scope> {
  if (ids === undefined) return scope;
  const unique = [...new Set(ids)];
  if (unique.length && !scope.project_id)
    throw badRequest('Only project scopes can be bound to repositories');
  if (unique.some((id) => !isUuid(id))) throw badRequest('repository_ids must be repository ids');
  const { rows } = await c.query<{ id: string }>(
    'SELECT id FROM repositories WHERE id = ANY($1::uuid[]) AND project_id = $2',
    [unique, scope.project_id],
  );
  if (rows.length !== unique.length)
    throw badRequest("repository_ids must be repositories of the scope's project");
  await c.query(
    'DELETE FROM scope_repositories WHERE scope_id = $1 AND NOT (repository_id = ANY($2::uuid[]))',
    [scope.id, unique],
  );
  for (const id of unique) {
    await c.query(
      'INSERT INTO scope_repositories (scope_id, repository_id) VALUES ($1, $2) ON CONFLICT DO NOTHING',
      [scope.id, id],
    );
  }
  return { ...scope, repository_ids: unique };
}

/** For scope lists: the sections in a scope's documents, archived ones left out. */
export const SCOPE_SECTIONS_SQL = `(SELECT count(*)::int FROM documents d JOIN sections s ON s.document_id = d.id
     WHERE d.scope_id = scopes.id AND s.archived_at IS NULL) AS section_count`;

/** Scopes defined at exactly this level (group, organization or project). */
export async function listScopes(
  db: Queryable,
  a: Access,
  level: { organization_id: string | null; project_id: string | null },
): Promise<Scope[]> {
  const lv = await resolveLevel(db, level);
  a.requireRead(lv.organization_id);
  const { rows } = await db.query<Scope>(
    `SELECT ${SCOPE_COLS}, ${SCOPE_SECTIONS_SQL} FROM scopes
      WHERE organization_id IS NOT DISTINCT FROM $1 AND project_id IS NOT DISTINCT FROM $2
      ORDER BY position, name`,
    [lv.organization_id, lv.project_id],
  );
  return rows;
}

export async function getScope(db: Queryable, a: Access, id: string): Promise<Scope> {
  const { rows } = await wrap(
    db.query<Scope>(`SELECT ${SCOPE_COLS} FROM scopes WHERE id = $1`, [id]),
  );
  if (!rows[0]) throw notFound('Scope');
  a.requireRead(rows[0].organization_id);
  return rows[0];
}

export async function createScope(
  db: Db,
  a: Access,
  level: { organization_id?: string | null; project_id?: string | null },
  input: ScopeInput,
  author: { actorId: string | null; note: string } = { actorId: a.actor.id, note: '' },
): Promise<Scope> {
  const lv = await resolveLevel(db, level);
  a.requireEdit(lv.organization_id);
  return insertScope(db, lv, input, author);
}

/**
 * createScope without the permission check, for proposals that were approved automatically.
 * A scope starts with a Guidelines document, with `guidelines` as its first sections: an empty
 * scope would never show in get_context, so agents could not see where its rules go.
 */
export async function insertScope(
  db: Db,
  lv: Level,
  input: ScopeInput,
  author: { actorId: string | null; note: string } = { actorId: null, note: '' },
): Promise<Scope> {
  if (!input.name.trim()) throw badRequest('name is required');
  const slug = input.slug || slugify(input.name);
  return wrap(
    tx(db, async (c) => {
      await claimSlug(c, 'scope', lv, slug, null, input.take_alias);
      const { rows } = await c.query<Scope>(
        `INSERT INTO scopes (organization_id, project_id, slug, name, description, path_globs, stacks, position)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${SCOPE_COLS}`,
        [
          lv.organization_id,
          lv.project_id,
          slug,
          input.name.trim(),
          input.description ?? '',
          cleanGlobs(input.path_globs),
          normalizeTags(input.stacks ?? []),
          input.position ?? 0,
        ],
      );
      const scope = await bindRepositories(c, rows[0], input.repository_ids);
      const doc = await insertDocument(
        c,
        { organization_id: lv.organization_id, project_id: lv.project_id, scope_id: scope.id },
        { kind: 'guidelines', title: 'Guidelines', slug: 'guidelines' },
      );
      for (const g of input.guidelines ?? [])
        await insertSection(c, doc.id, g, author.actorId, author.note);
      return scope;
    }),
  );
}

export async function updateScope(
  db: Db,
  a: Access,
  id: string,
  input: Partial<ScopeInput>,
): Promise<Scope> {
  const cur = await getScope(db, a, id);
  a.requireEdit(cur.organization_id);
  return wrap(tx(db, (c) => updateScopeRow(c, cur, input)));
}

/** updateScope without the permission check, for approved proposals. */
export async function updateScopeRow(
  c: Queryable,
  cur: Scope,
  input: Partial<ScopeInput>,
): Promise<Scope> {
  if (cur.archived_at)
    throw new AppError('conflict', `Scope "${cur.name}" is archived. Restore it first.`);
  const { rows } = await c.query<Scope>(
    `UPDATE scopes SET slug = $2, name = $3, description = $4, path_globs = $5, stacks = $6,
            position = $7, updated_at = now()
      WHERE id = $1 RETURNING ${SCOPE_COLS}`,
    [
      cur.id,
      input.slug ?? cur.slug,
      input.name?.trim() || cur.name,
      input.description ?? cur.description,
      input.path_globs ? cleanGlobs(input.path_globs) : cur.path_globs,
      input.stacks ? normalizeTags(input.stacks) : cur.stacks,
      input.position ?? cur.position,
    ],
  );
  return bindRepositories(c, rows[0], input.repository_ids);
}

/**
 * Internal: archive a scope. It stops applying, and its documents are disabled, so agents get
 * neither; restoreScope brings both back. No permission check.
 */
export async function archiveScopeRow(
  c: Queryable,
  scope: Scope,
  actorId: string | null,
): Promise<Scope> {
  // Only one of two requests that both read it active archives it: the other changes nothing.
  const { rows } = await c.query<Scope>(
    `UPDATE scopes SET archived_at = now(), archived_by = $2, updated_at = now()
      WHERE id = $1 AND archived_at IS NULL RETURNING ${SCOPE_COLS}`,
    [scope.id, actorId],
  );
  if (!rows[0]) throw new AppError('conflict', `Scope "${scope.name}" is already archived`);
  // The same moment marks the documents, so restoring enables only those it disabled.
  await c.query(
    `UPDATE documents SET disabled_at = (SELECT archived_at FROM scopes WHERE id = $1), disabled_by = $2
      WHERE scope_id = $1 AND disabled_at IS NULL`,
    [scope.id, actorId],
  );
  return rows[0];
}

/** Bring an archived scope back, with the documents archiving disabled. Editors only. */
export async function restoreScope(db: Db, a: Access, id: string): Promise<Scope> {
  const cur = await getScope(db, a, id);
  a.requireEdit(cur.organization_id);
  return tx(db, async (c) => {
    // Locked, so an archive or restore running at the same time waits and then sees this one.
    const { rows: locked } = await c.query<{ archived: boolean }>(
      'SELECT archived_at IS NOT NULL AS archived FROM scopes WHERE id = $1 FOR UPDATE',
      [cur.id],
    );
    if (!locked[0]?.archived) throw new AppError('conflict', `Scope "${cur.name}" is not archived`);
    await c.query(
      `UPDATE documents SET disabled_at = NULL, disabled_by = NULL
        WHERE scope_id = $1 AND disabled_at = (SELECT archived_at FROM scopes WHERE id = $1)`,
      [cur.id],
    );
    const { rows } = await c.query<Scope>(
      `UPDATE scopes SET archived_at = NULL, archived_by = NULL, updated_at = now()
        WHERE id = $1 RETURNING ${SCOPE_COLS}`,
      [cur.id],
    );
    return rows[0];
  });
}

/** Archive a scope now. Editors only; agents propose it (proposals.archiveScope). */
export async function archiveScope(db: Db, a: Access, id: string): Promise<Scope> {
  const cur = await getScope(db, a, id);
  a.requireEdit(cur.organization_id);
  return tx(db, (c) => archiveScopeRow(c, cur, a.actor.id));
}

export async function deleteScope(db: Db, a: Access, id: string): Promise<void> {
  const cur = await getScope(db, a, id);
  a.requireEdit(cur.organization_id);
  await db.query('DELETE FROM scopes WHERE id = $1', [id]);
}

// ───────────────────────────── documents ─────────────────────────────

export const DOC_COLS =
  'id, organization_id, project_id, scope_id, kind, slug, title, mode, position, created_at, updated_at, disabled_at';

/**
 * Documents at exactly one level. No permission check; callers check.
 * `forAgents` leaves out disabled documents, which agents never get.
 */
export async function documentsAt(
  db: Queryable,
  level: Level,
  opts: { forAgents?: boolean } = {},
): Promise<Document[]> {
  const { rows } = await db.query<Document>(
    `SELECT ${DOC_COLS} FROM documents
      WHERE organization_id IS NOT DISTINCT FROM $1 AND project_id IS NOT DISTINCT FROM $2
        AND scope_id IS NOT DISTINCT FROM $3 AND ($4::boolean IS NOT TRUE OR disabled_at IS NULL)
      ORDER BY kind, position, title`,
    [level.organization_id, level.project_id, level.scope_id, opts.forAgents ?? false],
  );
  return rows;
}

/**
 * Documents at exactly one level with when agents last read them, in one query. `level` is the
 * three SQL values for organization, project and scope (`$1` or a literal); with `forAgents`
 * (`true`/`false` or a parameter) disabled documents are left out. Map rows with `withActivity`.
 */
export const documentsWithActivitySql = (
  level: [string, string, string],
  forAgents: string,
) => `SELECT ${DOC_COLS}, ${lastReadSql('documents.id')} AS last_read_at,
         ${TRACKING_SINCE_SQL} AS tracking_since,
         (SELECT count(*)::int FROM sections s
           WHERE s.document_id = documents.id AND s.archived_at IS NULL) AS section_count
    FROM documents
   WHERE organization_id IS NOT DISTINCT FROM ${level[0]}::uuid
     AND project_id IS NOT DISTINCT FROM ${level[1]}::uuid
     AND scope_id IS NOT DISTINCT FROM ${level[2]}::uuid
     AND (${forAgents}::boolean IS NOT TRUE OR disabled_at IS NULL)
   ORDER BY kind, position, title`;

/** Documents at a level, with how much agents use them. Agents only see enabled ones. */
export async function listDocuments(
  db: Queryable,
  a: Access,
  level: Partial<Level>,
): Promise<(Document & DocumentActivity)[]> {
  const lv = await resolveLevel(db, level);
  a.requireRead(lv.organization_id);
  const { rows } = await db.query<Document & DocumentReadRow>(
    documentsWithActivitySql(['$1', '$2', '$3'], '$4'),
    [lv.organization_id, lv.project_id, lv.scope_id, a.isAgent],
  );
  return rows.map(withActivity);
}

/** Internal: load without a permission check. */
export async function loadDocument(db: Queryable, id: string): Promise<Document> {
  if (!isUuid(id)) throw notFound('Document');
  const { rows } = await db.query<Document>(`SELECT ${DOC_COLS} FROM documents WHERE id = $1`, [
    id,
  ]);
  if (!rows[0]) throw notFound('Document');
  return rows[0];
}

/** A full document UUID, or an unambiguous prefix of at least 8 hex characters ("d:" optional). */
export async function resolveDocumentRef(db: Queryable, ref: string): Promise<string> {
  const r = ref.trim().toLowerCase().replace(/^d:/, '');
  if (isUuid(r)) return r;
  if (!/^[0-9a-f-]{8,36}$/.test(r)) throw badRequest(`Invalid document id "${ref}"`);
  const { rows } = await db.query<{ id: string }>(
    "SELECT id FROM documents WHERE id::text LIKE $1 || '%' LIMIT 2",
    [r],
  );
  if (rows.length === 0) throw notFound('Document');
  if (rows.length > 1)
    throw badRequest(`Document id prefix "${ref}" is ambiguous; use more characters`);
  return rows[0].id;
}

export async function getDocument(db: Queryable, a: Access, id: string): Promise<Document> {
  const doc = await loadDocument(db, id);
  a.requireRead(doc.organization_id);
  if (a.isAgent && doc.disabled_at) throw disabledForAgents();
  return doc;
}

const disabledForAgents = () =>
  new AppError(
    'not_found',
    "This document is disabled, so agents can't read or change it. A person can enable it again in OpenPurpose.",
  );

/** Disable a document (agents stop getting it) or enable it again. */
export async function setDocumentDisabled(
  db: Db,
  a: Access,
  id: string,
  disabled: boolean,
): Promise<Document> {
  const cur = await getDocument(db, a, id);
  a.requireEdit(cur.organization_id);
  return tx(db, async (c) => {
    const { rows } = await c.query<Document>(
      `UPDATE documents SET disabled_at = CASE WHEN $2 THEN COALESCE(disabled_at, now()) END,
              disabled_by = CASE WHEN $2 THEN $3::uuid END
        WHERE id = $1 RETURNING ${DOC_COLS}`,
      [id, disabled, a.actor.id],
    );
    // A disabled purpose no longer gives the summary; enabled again, it does.
    await refreshAutoSummary(c, id);
    return rows[0];
  });
}

export interface DocumentInput {
  kind: DocKind;
  title: string;
  slug?: string;
  mode?: EditMode;
  position?: number;
}

/** Internal: no permission check. Used by bootstrap, project creation and learning approval. */
export async function insertDocument(
  db: Queryable,
  level: Level,
  input: DocumentInput,
): Promise<Document> {
  const kind = assertKind(input.kind);
  const { rows } = await wrap(
    db.query<Document>(
      `INSERT INTO documents (organization_id, project_id, scope_id, kind, slug, title, mode, position)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${DOC_COLS}`,
      [
        level.organization_id,
        level.project_id,
        level.scope_id,
        kind,
        input.slug ?? slugify(input.title),
        input.title.trim(),
        assertMode(input.mode) ?? 'propose',
        input.position ?? 0,
      ],
    ),
  );
  return rows[0];
}

export async function createDocument(
  db: Db,
  a: Access,
  level: Partial<Level>,
  input: DocumentInput,
): Promise<Document> {
  if (!input.title.trim()) throw badRequest('title is required');
  const lv = await resolveLevel(db, level);
  a.requireEdit(lv.organization_id);
  return insertDocument(db, lv, input);
}

export async function updateDocument(
  db: Db,
  a: Access,
  id: string,
  input: Partial<Omit<DocumentInput, 'kind'>> & { kind?: DocKind },
): Promise<Document> {
  const cur = await getDocument(db, a, id);
  a.requireEdit(cur.organization_id);
  const { rows } = await wrap(
    db.query<Document>(
      `UPDATE documents SET kind = $2, title = $3, slug = $4, mode = $5, position = $6, updated_at = now()
      WHERE id = $1 RETURNING ${DOC_COLS}`,
      [
        id,
        input.kind ? assertKind(input.kind) : cur.kind,
        input.title ?? cur.title,
        input.slug ?? cur.slug,
        assertMode(input.mode) ?? cur.mode,
        input.position ?? cur.position,
      ],
    ),
  );
  return rows[0];
}

export async function deleteDocument(db: Db, a: Access, id: string): Promise<void> {
  const cur = await getDocument(db, a, id);
  a.requireEdit(cur.organization_id);
  await tx(db, async (c) => {
    await c.query('DELETE FROM documents WHERE id = $1', [id]);
    if (cur.kind === 'purpose' && cur.project_id && !cur.scope_id)
      await refreshProjectSummary(c, cur.project_id);
  });
}

/**
 * Find (or create) the "Learnings" document at a level. A newly approved
 * learning must reach agents, so a disabled one is enabled again.
 */
export async function ensureLearningsDocument(db: Queryable, level: Level): Promise<Document> {
  const existing = (await documentsAt(db, level)).find((d) => d.kind === 'learnings');
  if (existing?.disabled_at) {
    const { rows } = await db.query<Document>(
      `UPDATE documents SET disabled_at = NULL, disabled_by = NULL WHERE id = $1 RETURNING ${DOC_COLS}`,
      [existing.id],
    );
    return rows[0];
  }
  if (existing) return existing;
  return insertDocument(db, level, {
    kind: 'learnings',
    title: 'Learnings',
    slug: 'learnings',
    mode: 'propose',
    position: 100,
  });
}

// ───────────────────────────── sections ─────────────────────────────

export const SECTION_COLS = `s.id, s.document_id, s.heading, s.body, s.mode, s.pinned, s.position, s.version, s.updated_at,
  s.updated_by, a.name AS updated_by_name, s.archived_at,
  (SELECT x.name FROM actors x WHERE x.id = s.archived_by) AS archived_by_name`;

/** Accept a full section UUID or an unambiguous prefix of at least 8 hex characters. */
export async function resolveSectionRef(db: Queryable, ref: string): Promise<string> {
  const r = ref.trim().toLowerCase().replace(/^s:/, '');
  if (isUuid(r)) return r;
  if (!/^[0-9a-f-]{8,36}$/.test(r)) throw badRequest(`Invalid section id "${ref}"`);
  const { rows } = await db.query<{ id: string }>(
    'SELECT id FROM sections WHERE id::text LIKE $1 || \'%\' LIMIT 2',
    [r],
  );
  if (rows.length === 0) throw notFound('Section');
  if (rows.length > 1)
    throw badRequest(`Section id prefix "${ref}" is ambiguous; use more characters`);
  return rows[0].id;
}

/** Internal: load without a permission check. */
export async function loadSection(
  db: Queryable,
  ref: string,
  opts: { forUpdate?: boolean } = {},
): Promise<Section> {
  const id = await resolveSectionRef(db, ref);
  const { rows } = await db.query<Section>(
    `SELECT ${SECTION_COLS} FROM sections s LEFT JOIN actors a ON a.id = s.updated_by
      WHERE s.id = $1 ${opts.forUpdate ? 'FOR UPDATE OF s' : ''}`,
    [id],
  );
  if (!rows[0]) throw notFound('Section');
  return rows[0];
}

/** A section plus the organization it belongs to (for permission checks). */
export async function getSection(
  db: Queryable,
  a: Access,
  ref: string,
  opts: { forUpdate?: boolean } = {},
): Promise<Section & { organization_id: string | null }> {
  const s = await loadSection(db, ref, opts);
  const doc = await loadDocument(db, s.document_id);
  a.requireRead(doc.organization_id);
  if (a.isAgent && doc.disabled_at) throw disabledForAgents();
  if (a.isAgent && s.archived_at)
    throw new AppError(
      'not_found',
      `Section "${s.heading}" is archived, so agents can't read or change it. A person can restore it in OpenPurpose.`,
    );
  return { ...s, organization_id: doc.organization_id };
}

/** The sections of documents, in order. Archived sections are left out. */
export async function listSections(db: Queryable, documentIds: string[]): Promise<Section[]> {
  if (documentIds.length === 0) return [];
  const { rows } = await db.query<Section>(
    `SELECT ${SECTION_COLS} FROM sections s LEFT JOIN actors a ON a.id = s.updated_by
      WHERE s.document_id = ANY($1::uuid[]) AND s.archived_at IS NULL
      ORDER BY s.document_id, s.position, s.created_at`,
    [documentIds],
  );
  return rows;
}

/** Re-index the [[wikilinks]] of a section. Called on every write. */
export async function syncLinks(c: Queryable, sectionId: string, body: string): Promise<void> {
  await c.query('DELETE FROM section_links WHERE section_id = $1', [sectionId]);
  const links = extractLinks(body);
  if (links.length === 0) return;
  await c.query(
    `INSERT INTO section_links (section_id, target_kind, target, label)
     SELECT $1, k, t, l FROM unnest($2::text[], $3::text[], $4::text[]) AS x(k, t, l)
     ON CONFLICT DO NOTHING`,
    [sectionId, links.map((l) => l.kind), links.map((l) => l.target), links.map((l) => l.label)],
  );
}

export interface SectionInput {
  heading: string;
  body?: string;
  mode?: EditMode;
  position?: number;
}

/** Internal: insert + version 1 snapshot. No permission check. */
export async function insertSection(
  c: Queryable,
  documentId: string,
  input: SectionInput,
  actorId: string | null,
  note: string,
): Promise<Section> {
  if (!input.heading.trim()) throw badRequest('heading is required');
  const doc = await loadDocument(c, documentId);
  let position = input.position;
  if (position === undefined) {
    const { rows } = await c.query<{ next: number }>(
      'SELECT COALESCE(MAX(position) + 1, 0) AS next FROM sections WHERE document_id = $1',
      [documentId],
    );
    position = rows[0].next;
  }
  const { rows } = await c.query<{ id: string }>(
    `INSERT INTO sections (document_id, heading, body, mode, position, updated_by)
     VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
    [
      documentId,
      input.heading.trim(),
      input.body ?? '',
      assertMode(input.mode) ?? doc.mode,
      position,
      actorId,
    ],
  );
  const id = rows[0].id;
  await syncLinks(c, id, input.body ?? '');
  await c.query(
    `INSERT INTO section_versions (section_id, version, heading, body, mode, actor_id, note)
     SELECT id, version, heading, body, mode, $2, $3 FROM sections WHERE id = $1`,
    [id, actorId, note],
  );
  await c.query('UPDATE documents SET updated_at = now() WHERE id = $1', [documentId]);
  await refreshAutoSummary(c, documentId);
  return loadSection(c, id);
}

export interface SectionChange {
  heading?: string;
  body?: string;
  mode?: EditMode;
}

/** Internal: bump version, snapshot. No permission check. Archived sections can't change. */
export async function applySectionChange(
  c: Queryable,
  section: Section,
  change: SectionChange,
  actorId: string | null,
  note: string,
): Promise<Section> {
  const heading = change.heading?.trim() || section.heading;
  const body = change.body ?? section.body;
  const mode = assertMode(change.mode) ?? section.mode;
  if (section.archived_at)
    throw new AppError('conflict', `Section "${section.heading}" is archived. Restore it first.`);
  if (heading === section.heading && body === section.body && mode === section.mode) return section;
  await c.query(
    `UPDATE sections SET heading = $2, body = $3, mode = $4, version = version + 1,
            updated_at = now(), updated_by = $5
      WHERE id = $1`,
    [section.id, heading, body, mode, actorId],
  );
  if (body !== section.body) await syncLinks(c, section.id, body);
  await c.query(
    `INSERT INTO section_versions (section_id, version, heading, body, mode, actor_id, note)
     SELECT id, version, heading, body, mode, $2, $3 FROM sections WHERE id = $1`,
    [section.id, actorId, note],
  );
  await c.query('UPDATE documents SET updated_at = now() WHERE id = $1', [section.document_id]);
  if (body !== section.body) await refreshAutoSummary(c, section.document_id);
  return loadSection(c, section.id);
}

/** The summary a project's purpose gives: the first sentence of its first section. */
export async function purposeSummary(c: Queryable, projectId: string): Promise<string> {
  const { rows } = await c.query<{ body: string }>(
    `SELECT s.body FROM documents d JOIN sections s ON s.document_id = d.id
      WHERE d.project_id = $1 AND d.scope_id IS NULL AND d.kind = 'purpose' AND d.disabled_at IS NULL
        AND s.archived_at IS NULL
      ORDER BY d.position, s.position LIMIT 1`,
    [projectId],
  );
  return summaryFrom(rows[0]?.body ?? '');
}

/** After a project purpose changes: a summary nobody set by hand follows it. */
async function refreshAutoSummary(c: Queryable, documentId: string): Promise<void> {
  const { rows } = await c.query<{ project_id: string }>(
    `SELECT d.project_id FROM documents d JOIN projects p ON p.id = d.project_id
      WHERE d.id = $1 AND d.kind = 'purpose' AND d.scope_id IS NULL AND p.summary_auto`,
    [documentId],
  );
  const projectId = rows[0]?.project_id;
  if (projectId) await refreshProjectSummary(c, projectId);
}

/** A project's summary, from its purpose again, unless someone set it by hand. */
async function refreshProjectSummary(c: Queryable, projectId: string): Promise<void> {
  await c.query('UPDATE projects SET summary = $2 WHERE id = $1 AND summary_auto', [
    projectId,
    await purposeSummary(c, projectId),
  ]);
}

export function checkVersion(section: Section, expected: number | undefined): void {
  if (expected !== undefined && expected !== section.version) {
    throw new AppError(
      'conflict',
      `Section was changed by someone else (now at version ${section.version}, you had ${expected}). Re-read it and try again.`,
      {
        current_version: section.version,
      },
    );
  }
}

export async function reorderSections(
  db: Db,
  a: Access,
  documentId: string,
  ids: string[],
): Promise<Section[]> {
  const doc = await getDocument(db, a, documentId);
  a.requireEdit(doc.organization_id);
  return tx(db, async (c) => {
    for (let i = 0; i < ids.length; i++) {
      await c.query('UPDATE sections SET position = $3 WHERE id = $1 AND document_id = $2', [
        ids[i],
        documentId,
        i,
      ]);
    }
    // A purpose's first section gives the summary.
    await refreshAutoSummary(c, documentId);
    return listSections(c, [documentId]);
  });
}

/** Delete a section for good, with its history. Only archived sections: archive it first. */
/**
 * Pin a section so agents always get it in full, or unpin it. Editors and admins only: it decides
 * what every agent reads, like the edit mode. It doesn't make a new version.
 */
export async function setSectionPinned(
  db: Queryable,
  a: Access,
  ref: string,
  pinned: boolean,
): Promise<Section> {
  const s = await getSection(db, a, ref);
  a.requireEdit(s.organization_id);
  if (s.archived_at)
    throw new AppError('conflict', `Section "${s.heading}" is archived. Restore it first.`);
  await db.query('UPDATE sections SET pinned = $2 WHERE id = $1', [s.id, pinned]);
  return loadSection(db, s.id);
}

export async function deleteSection(db: Db, a: Access, ref: string): Promise<void> {
  const s = await getSection(db, a, ref);
  a.requireEdit(s.organization_id);
  if (!s.archived_at)
    throw new AppError(
      'conflict',
      `Archive "${s.heading}" before deleting it. Archived sections can be restored; deleted ones can't.`,
    );
  await db.query('DELETE FROM sections WHERE id = $1', [s.id]);
}

/**
 * Internal: archive a section. It stays in its document with its history, but agents no longer
 * get it, and its [[links]] stop counting until it's restored. No permission check.
 */
export async function archiveSectionRow(
  c: Queryable,
  section: Section,
  actorId: string | null,
): Promise<Section> {
  if (section.archived_at)
    throw new AppError('conflict', `Section "${section.heading}" is already archived`);
  await c.query('UPDATE sections SET archived_at = now(), archived_by = $2 WHERE id = $1', [
    section.id,
    actorId,
  ]);
  await c.query('DELETE FROM section_links WHERE section_id = $1', [section.id]);
  await c.query('UPDATE documents SET updated_at = now() WHERE id = $1', [section.document_id]);
  await refreshAutoSummary(c, section.document_id);
  return loadSection(c, section.id);
}

/** Bring an archived section back. People with edit rights only. */
export async function restoreSection(db: Db, a: Access, ref: string): Promise<Section> {
  return tx(db, async (c) => {
    const s = await getSection(c, a, ref, { forUpdate: true });
    a.requireEdit(s.organization_id);
    if (!s.archived_at) throw new AppError('conflict', `Section "${s.heading}" isn't archived`);
    await c.query('UPDATE sections SET archived_at = NULL, archived_by = NULL WHERE id = $1', [
      s.id,
    ]);
    await syncLinks(c, s.id, s.body);
    await c.query('UPDATE documents SET updated_at = now() WHERE id = $1', [s.document_id]);
    await refreshAutoSummary(c, s.document_id);
    return loadSection(c, s.id);
  });
}

/**
 * Internal: move a section to another document, with its id, history and review threads. It goes
 * to `position` (0 = first; past the end or null = last). Open proposals for the section follow
 * it. No permission check.
 */
export async function moveSectionRow(
  c: Queryable,
  section: Section,
  target: Document,
  position: number | null,
): Promise<Section> {
  if (section.archived_at)
    throw new AppError('conflict', `Section "${section.heading}" is archived. Restore it first.`);
  if (target.id === section.document_id)
    throw badRequest('The section is already in that document. Reorder it in the web app instead.');
  const { rows } = await c.query<{ next: number }>(
    'SELECT COALESCE(MAX(position) + 1, 0) AS next FROM sections WHERE document_id = $1',
    [target.id],
  );
  const at = position === null ? rows[0].next : Math.max(0, Math.min(position, rows[0].next));
  await c.query(
    'UPDATE sections SET position = position + 1 WHERE document_id = $1 AND position >= $2',
    [target.id, at],
  );
  await c.query('UPDATE sections SET document_id = $2, position = $3 WHERE id = $1', [
    section.id,
    target.id,
    at,
  ]);
  await c.query(
    `UPDATE proposals SET document_id = $2, organization_id = $3, project_id = $4, scope_id = $5
      WHERE section_id = $1 AND status IN ('pending', 'changes_requested')
        AND kind NOT IN ('archive_section', 'move_section')`,
    [section.id, target.id, target.organization_id, target.project_id, target.scope_id],
  );
  await c.query('UPDATE documents SET updated_at = now() WHERE id = ANY($1::uuid[])', [
    [section.document_id, target.id],
  ]);
  // Out of a purpose, or into one, can change the first section the summary comes from.
  await refreshAutoSummary(c, section.document_id);
  await refreshAutoSummary(c, target.id);
  return loadSection(c, section.id);
}

export async function listVersions(
  db: Queryable,
  a: Access,
  ref: string,
): Promise<SectionVersion[]> {
  const s = await getSection(db, a, ref);
  const { rows } = await db.query<SectionVersion>(
    `SELECT v.id::text, v.section_id, v.version, v.heading, v.body, v.mode, v.actor_id,
            a.name AS actor_name, v.note, v.created_at
       FROM section_versions v LEFT JOIN actors a ON a.id = v.actor_id
      WHERE v.section_id = $1 ORDER BY v.version DESC`,
    [s.id],
  );
  return rows;
}

export async function revertSection(
  db: Db,
  a: Access,
  ref: string,
  version: number,
): Promise<Section> {
  return tx(db, async (c) => {
    const s = await getSection(c, a, ref, { forUpdate: true });
    a.requireEdit(s.organization_id);
    const { rows } = await c.query<SectionVersion>(
      'SELECT heading, body, mode FROM section_versions WHERE section_id = $1 AND version = $2',
      [s.id, version],
    );
    if (!rows[0]) throw notFound(`Version ${version}`);
    return applySectionChange(c, s, rows[0], a.actor.id, `Reverted to version ${version}`);
  });
}

// ───────────────────────────── search ─────────────────────────────

export interface SearchHit {
  section_id: string;
  heading: string;
  snippet: string;
  mode: EditMode;
  document_id: string;
  document_title: string;
  organization_id: string | null;
  organization_slug: string | null;
  project_id: string | null;
  project_slug: string | null;
  scope_slug: string | null;
  rank: number;
}

export interface SearchOptions {
  /** Only that project, its organization and the group-wide content. */
  projectId?: string | null;
  organizationId?: string | null;
  /**
   * Where the searcher is: hits there rank first (the project, then its organization). Nothing is
   * left out.
   */
  nearProjectId?: string | null;
  nearOrganizationId?: string | null;
  /** Only hits in the near project, or in the near organization (with its projects). */
  within?: 'project' | 'organization';
  limit?: number;
}

/** Full-text search over everything the actor can read. */
export async function searchSections(
  db: Queryable,
  a: Access,
  query: string,
  opts: SearchOptions = {},
): Promise<SearchHit[]> {
  const q = query.trim();
  if (!q) return [];
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 100);
  let orgFilter: string | null = opts.organizationId ?? null;
  if (opts.projectId)
    orgFilter = (await resolveLevel(db, { project_id: opts.projectId })).organization_id;
  const nearProject = opts.nearProjectId ?? null;
  const nearOrg = nearProject
    ? (await resolveLevel(db, { project_id: nearProject })).organization_id
    : (opts.nearOrganizationId ?? null);
  if (opts.within === 'project' && !nearProject)
    throw badRequest('within=project needs near_project_id');
  if (opts.within === 'organization' && !nearOrg)
    throw badRequest('within=organization needs near_project_id or near_organization_id');
  const { rows } = await db.query<SearchHit>(
    `WITH q AS (SELECT websearch_to_tsquery('simple', $1) AS tsq)
     SELECT s.id AS section_id, s.heading, s.mode, d.id AS document_id, d.title AS document_title,
            d.organization_id, o.slug AS organization_slug, d.project_id, p.slug AS project_slug, sc.slug AS scope_slug,
            ts_rank(s.search, q.tsq) + CASE WHEN s.heading ILIKE '%' || $1 || '%' THEN 0.5 ELSE 0 END
              + CASE WHEN d.project_id = $6::uuid THEN 2 WHEN d.organization_id = $7::uuid THEN 1 ELSE 0 END AS rank,
            ts_headline('simple', s.body, q.tsq, 'MaxWords=30, MinWords=10, StartSel=**, StopSel=**') AS snippet
       FROM sections s
       JOIN documents d ON d.id = s.document_id
       LEFT JOIN organizations o ON o.id = d.organization_id
       LEFT JOIN projects p ON p.id = d.project_id
       LEFT JOIN scopes sc ON sc.id = d.scope_id
       CROSS JOIN q
      WHERE (s.search @@ q.tsq OR s.heading ILIKE '%' || $1 || '%' OR s.body ILIKE '%' || $1 || '%')
        AND s.archived_at IS NULL
        AND (d.organization_id IS NULL OR d.organization_id = ANY($2::uuid[]))
        AND ($3::uuid IS NULL OR d.organization_id IS NULL OR d.organization_id = $3::uuid)
        AND ($4::uuid IS NULL OR d.project_id IS NULL OR d.project_id = $4::uuid)
        AND ($8::text IS DISTINCT FROM 'project' OR d.project_id = $6::uuid)
        AND ($8::text IS DISTINCT FROM 'organization' OR d.organization_id = $7::uuid)
        AND ($9::boolean IS NOT TRUE OR d.disabled_at IS NULL)
      ORDER BY rank DESC, s.updated_at DESC
      LIMIT $5`,
    [
      q,
      a.readableOrgIds(),
      orgFilter,
      opts.projectId ?? null,
      limit,
      nearProject,
      nearOrg,
      opts.within ?? null,
      a.isAgent,
    ],
  );
  return rows;
}
