# Plan: clearer instructions for agents

How agents learn to set up scopes, keep the project summary current and maintain the context
they share. Agreed December 2026.

## Problems

1. The server instructions (about 4.3 KB) are cut off by some MCP clients before the step that
   names the skills, so agents never learn the setup guides exist.
2. The workflow is written four times (server instructions, `agent/AGENTS.snippet.md`, the
   Connect page, the skills) and the copies have drifted.
3. Agents can't change a project's summary or name. The summary is set once from the first line
   of the purpose and goes stale when the purpose is rewritten.
4. Scopes can be created but not corrected or retired. `list_scopes` hides pending scope
   proposals, so two agents can propose the same scope.
5. Gaps (placeholder purpose, missing glossary, scopes without rules, stacks no scope covers)
   are reported in different places or not at all.
6. Write tools end their replies inconsistently: some say what to tell the user and what to call
   next, some don't.

## Decisions

- Agents may propose a new project name; slugs stay in the web UI.
- The summary follows the first sentence of the project purpose until a person sets it by hand.
- Archiving a scope also disables its documents; restoring the scope brings them back.

## Work

1. **Short core instructions, one source.** `SERVER_INSTRUCTIONS` is a short loop with the
   skills named near the top; detail lives in tool descriptions and in `get_context`. The
   AGENTS snippet lives in `agent/AGENTS.snippet.md`, and the Connect page uses the same text. A
   test checks the size, that every tool named exists, and that every skill is named.
2. **Project details.** `update_project` changes name, summary and websites: applied for
   editors, a proposal (`edit_project`) for agents. `create_project` takes a summary and says
   what to do next. Editing the purpose refreshes a summary that still follows it.
3. **Scope lifecycle.** `update_scope` (paths, stacks, description, name, repository binding)
   and `archive_scope`, both proposals for agents. `list_scopes` shows pending scope proposals and
   the number of rules in each scope. `create_scope` refuses a scope a pending proposal already
   covers and warns about overlapping paths. A decision table says when to use paths, stacks,
   `this_repository_only` and organization level.
4. **Gaps in `get_context`.** One ranked block, "Gaps you can fill", each with the call that
   fills it: in full when describing or setting up a project, as one line otherwise.
5. **Skills.** `describe-project` and `init-openpurpose` use the new tools; a new
   `tidy-context` skill archives duplicates, moves misfiled rules, fixes scopes and refreshes the
   summary.
6. **Replies.** Every write tool says what happened, what to tell the user, and the next call.
7. **Tests** for each tool and for the instructions staying in step.
