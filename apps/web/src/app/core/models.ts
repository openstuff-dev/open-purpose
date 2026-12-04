/**
 * Shapes identical on server and web live in @openpurpose/contracts; the rest are API
 * response shapes.
 */
import type {
  Actor,
  AgentPermissions,
  DocumentActivity,
  SectionActivity,
  DocKind,
  EditMode,
  GraphNode,
  GroupRef,
  ProposalKind,
  ChangeSpec,
  ScopeSpec,
  DocumentSpec,
  ProposalStatus,
  Repository,
  Role,
  Scope,
  SlugAlias,
  Website,
} from '@openpurpose/contracts';

export type {
  Website,
  Actor,
  ActorKind,
  AgentPermissions,
  AgentReview,
  DocKind,
  EditMode,
  Graph,
  GraphEdge,
  GraphNode,
  GroupRef,
  LinkRef,
  LinkResolution,
  NodeType,
  ProposalCounts,
  ProposalKind,
  ProposalStatus,
  Repository,
  Review,
  ReviewComment,
  ReviewEvent,
  ReviewRevision,
  ReviewThread,
  Role,
  Scope,
  SlugAlias,
  SlugKind,
  SlugRename,
  SlugRenameRef,
  ExportIncludes,
  Finding,
  FindingCounts,
  FindingStatus,
  ImportChange,
  ImportChangePolicy,
  ImportOptions,
  ImportOrgChoice,
  ImportReport,
  ActivityFigure,
  ActivityPeriod,
  DocumentActivity,
  OrgActivity,
  SectionActivity,
  Staleness,
  AuthConfig,
  AuthMethod,
  AuthStartResult,
  AuthStatus,
  SignInErrorCode,
  SignupMode,
  SignupStatus,
  PendingSignup,
  InviteMemberRequest,
  InviteMemberResult,
} from '@openpurpose/contracts';

export const EDIT_MODES: EditMode[] = ['locked', 'propose', 'open'];
export const DOC_KINDS: DocKind[] = [
  'purpose',
  'business_logic',
  'glossary',
  'guidelines',
  'reference',
  'learnings',
];

export const KIND_LABEL: Record<DocKind, string> = {
  purpose: 'Purpose',
  business_logic: 'Business logic',
  glossary: 'Glossary',
  guidelines: 'Guidelines',
  reference: 'Reference',
  learnings: 'Learnings',
};

export const MODE_LABEL: Record<EditMode, string> = {
  locked: 'Locked',
  propose: 'Agents propose',
  open: 'Agents edit',
};

export const MODE_HELP: Record<EditMode, string> = {
  locked: 'Agents can read this but not change it or suggest changes.',
  propose: 'Agent changes arrive in the inbox for a human to approve.',
  open: 'Agents can change this directly. Every change is kept in history.',
};

export const ROLE_LABEL: Record<Role, string> = {
  admin: 'Admin',
  editor: 'Editor',
  viewer: 'Viewer',
  agent: 'Agent',
};

export interface Organization {
  id: string;
  slug: string;
  name: string;
  summary: string;
  /** Applies while the group has a single organization. null = no limit. */
  context_max_tokens: number | null;
  /** Empty when the organization isn't readable. */
  websites: Website[];
  created_at: string;
  archived_at: string | null;
  readable: boolean;
  role: Role | null;
  projects: number | null;
  /** Organizations whose members may read this one. */
  readers: string[];
  /** Old slugs it still answers to. */
  aliases: SlugAlias[];
}

export interface Me {
  actor: Actor;
  groups: GroupRef[];
  group: GroupRef & {
    role: Role | null;
    can_admin: boolean;
    can_edit: boolean;
    /** Applies once the group has several organizations. null = no limit. */
    context_max_tokens: number | null;
  };
  organizations: Organization[];
  current_organization_id: string | null;
  /** Set while agent mode is on. */
  agent_view: {
    organization_id: string;
    readable_organization_ids: string[];
    switchable_organization_ids: string[];
  } | null;
  public_url: string;
  version: string;
}

/** The sidebar badges (GET /me/counts). */
export interface Counts {
  pending_proposals: number;
  /** New findings this person could sort. */
  new_findings: number;
}

export interface OrgRef {
  id: string;
  slug: string;
  name: string;
}

export interface Project {
  id: string;
  organization_id: string;
  organization_slug?: string;
  organization_name?: string;
  slug: string;
  name: string;
  summary: string;
  reviewed: boolean;
  websites: Website[];
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  repository_count?: number;
  pending_proposals?: number;
  /** Project lists only: sections in its documents and its scopes' documents. */
  section_count?: number;
}

export interface Doc {
  id: string;
  organization_id: string | null;
  project_id: string | null;
  scope_id: string | null;
  kind: DocKind;
  slug: string;
  title: string;
  mode: EditMode;
  position: number;
  created_at: string;
  updated_at: string;
  /** Disabled documents stay here, but agents don't get them. */
  disabled_at: string | null;
  /** Set on document lists; missing on a document just created. */
  staleness?: DocumentActivity['staleness'];
  /** Set on document lists: how many sections it has. */
  section_count?: number;
}

export interface Section {
  id: string;
  document_id: string;
  heading: string;
  body: string;
  mode: EditMode;
  /** Agents always get it in full, even where the rest is first sentences. */
  pinned: boolean;
  position: number;
  version: number;
  updated_at: string;
  updated_by: string | null;
  updated_by_name: string | null;
  /** Archived: kept with its history, but agents don't get it. */
  archived_at: string | null;
  archived_by_name: string | null;
}

/** A document a section can move to. */
export interface MoveTarget {
  id: string;
  title: string;
  kind: DocKind;
  /** Where it hangs, e.g. "Customer Portal › Frontend". */
  where: string;
}

export interface DocDetail extends Omit<Doc, 'staleness'>, DocumentActivity {
  sections: (Section & { activity: SectionActivity })[];
  /** Newest first. */
  archived_sections: Section[];
  project: Project | null;
  scope: Scope | null;
  organization: OrgRef | null;
  can_edit: boolean;
}

export interface ProjectDetail extends Project {
  organization: OrgRef;
  can_edit: boolean;
  repositories: Repository[];
  scopes: Scope[];
  documents: Doc[];
  apis: ApiSpec[];
  aliases: SlugAlias[];
}

/** An OpenAPI / Swagger spec attached to a project. */
export interface ApiSpec {
  id: string;
  project_id: string;
  name: string;
  source_url: string | null;
  filename: string | null;
  source_format: 'json' | 'yaml';
  spec_version: string;
  title: string;
  version: string;
  endpoint_count: number;
  schema_count: number;
  fetched_at: string | null;
  fetch_error: string | null;
  updated_at: string;
  updated_by_name: string | null;
}

export interface ApiOperationRow {
  key: string;
  method: string;
  path: string;
  summary: string;
  operation_id: string;
  tags: string[];
  deprecated: boolean;
}

export interface ApiSpecDetail extends ApiSpec {
  can_edit: boolean;
  description: string;
  servers: string[];
  operations: ApiOperationRow[];
  schemas: string[];
}

export interface ScopeDetail extends Scope {
  documents: Doc[];
  project: Project | null;
  /** The project's repositories, to pick from (empty for organization and group scopes). */
  repositories: Repository[];
  organization: OrgRef | null;
  can_edit: boolean;
  aliases: SlugAlias[];
}

export interface SectionVersion {
  id: string;
  version: number;
  heading: string;
  body: string;
  mode: EditMode;
  actor_name: string | null;
  note: string;
  created_at: string;
}

export interface Proposal {
  id: string;
  kind: ProposalKind;
  status: ProposalStatus;
  organization_id: string | null;
  organization_slug: string | null;
  organization_name: string | null;
  can_review: boolean;
  project_id: string | null;
  scope_id: string | null;
  document_id: string | null;
  section_id: string | null;
  base_version: number | null;
  heading: string;
  body: string;
  rationale: string;
  context: {
    remote?: string | null;
    path?: string | null;
    stacks?: string[];
    manifests?: string[];
    /** Scope proposals: how many files the paths match, as the agent counted them. */
    matching_files?: number | null;
  };
  created_by: string | null;
  created_by_name: string | null;
  created_at: string;
  reviewed_at: string | null;
  review_note: string;
  result_section_id: string | null;
  /** new_scope only: slug, paths, stacks and repositories of the scope to create. */
  scope_spec: ScopeSpec | null;
  /** new_scope only: the scope created on approval. */
  result_scope_id: string | null;
  /** new_document only: the kind and slug of the document to create. */
  document_spec: DocumentSpec | null;
  /** edit_project and edit_scope only: what changes besides heading and body. */
  change_spec?: ChangeSpec | null;
  /** move_section only: the document the section moves to, and its position there (null = last). */
  target_document_id: string | null;
  target_position: number | null;
  target_document_title: string | null;
  target_location: string | null;
  /** Approved without review: an admin lets the agent who made it skip review. */
  auto_approved: boolean;
  project_slug: string | null;
  project_name: string | null;
  scope_slug: string | null;
  scope_name: string | null;
  document_title: string | null;
  current_heading: string | null;
  current_body: string | null;
  current_version: number | null;
  created_by_kind: 'human' | 'agent' | null;
  reviewed_by_name: string | null;
  result_document_id: string | null;
  /** new_scope only: the remote keys of the repositories it would be bound to. */
  scope_repositories: string[] | null;
  result_scope_slug: string | null;
  section_mode: EditMode | null;
  document_mode: EditMode | null;
  revision: number;
  updated_at: string;
  open_threads: number;
  comment_count: number;
  awaiting: 'review' | 'author' | null;
}

export type EditResult =
  { status: 'applied'; section: Section } | { status: 'proposed'; proposal: Proposal };

export interface ContextResult {
  group: { name: string };
  organization: OrgRef | null;
  project: Project | null;
  resolution: {
    via: string | null;
    remote: { key: string } | null;
    suggestions: { slug: string; name: string; organization_slug: string }[];
  };
  path: string;
  stacks: string[];
  blocks: {
    level: string;
    label: string;
    scope: { slug: string; name: string; reason: string } | null;
    documents: {
      id: string;
      kind: DocKind;
      title: string;
      sections: (Section & { shortened?: boolean; brief?: boolean })[];
    }[];
  }[];
  learning_target: { label: string };
  related: { direction: 'uses' | 'used_by'; node: GraphNode }[];
  apis: (ApiSpec & { project_ref: string; project_name: string; relation: 'this' | 'uses' | 'used_by' })[];
  /** tokens are estimated as characters / 4. */
  budget: { max_tokens: number | null; tokens: number; shortened: number; brief: number };
  markdown: string;
}

export interface TokenRow {
  id: string;
  prefix: string;
  label: string;
  created_at: string;
  last_used_at: string | null;
  revoked_at: string | null;
}

export interface Member extends Actor {
  /** People added by email or who signed in through a provider. */
  email: string | null;
  created_at: string;
  disabled_at: string | null;
  memberships: { id: string; organization_id: string | null; role: Role }[];
  tokens: {
    id: string;
    prefix: string;
    label: string;
    created_at: string;
    last_used_at: string | null;
    revoked_at: string | null;
  }[];
  /** Agents only: what they may do without a person's review. */
  permissions: AgentPermissions | null;
  manageable: boolean;
}

export interface GroupRow extends GroupRef {
  created_at: string;
  organizations: number;
  members: number;
}

export interface SearchHit {
  organization_id: string | null;
  organization_slug: string | null;
  project_id: string | null;
  section_id: string;
  heading: string;
  snippet: string;
  mode: EditMode;
  document_id: string;
  document_title: string;
  project_slug: string | null;
  scope_slug: string | null;
}

export interface LinkTarget {
  type: 'project' | 'term';
  value: string;
  label: string;
  where: string;
}

/** Where a document or learning lives. All null = group-wide. */
export interface Level {
  organization_id: string | null;
  project_id?: string | null;
  scope_id?: string | null;
}
