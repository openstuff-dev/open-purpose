-- Agents can now change a project's name, summary and websites, and correct or retire scopes, through
-- proposals a person reviews like any other.
--
-- edit_project proposals point at the project (project_id): heading holds the new name and body the
-- new summary, so revisions and suggestions work on them; change_spec holds the rest, e.g.
-- {"websites": [...]}.
-- edit_scope proposals point at the scope (scope_id): heading holds its name and body its
-- description; change_spec holds {"path_globs": [...], "stacks": [...], "repository_ids": [...]}.
-- archive_scope proposals point at the scope; heading and body hold a copy for review.

ALTER TYPE proposal_kind ADD VALUE 'edit_project';
ALTER TYPE proposal_kind ADD VALUE 'edit_scope';
ALTER TYPE proposal_kind ADD VALUE 'archive_scope';

ALTER TABLE proposals ADD COLUMN change_spec jsonb;

-- The summary follows the first sentence of the project purpose until someone sets it by hand.
ALTER TABLE projects ADD COLUMN summary_auto boolean NOT NULL DEFAULT false;
UPDATE projects p SET summary_auto = true
 WHERE p.summary = ''
    OR p.summary = (SELECT left(split_part(trim(s.body), E'\n', 1), 200)
                      FROM documents d JOIN sections s ON s.document_id = d.id
                     WHERE d.project_id = p.id AND d.scope_id IS NULL AND d.kind = 'purpose'
                       AND s.archived_at IS NULL
                     ORDER BY d.position, s.position LIMIT 1);

-- An archived scope no longer applies and its documents are disabled; restoring it brings both back.
ALTER TABLE scopes
  ADD COLUMN archived_at timestamptz,
  ADD COLUMN archived_by uuid REFERENCES actors(id) ON DELETE SET NULL;
