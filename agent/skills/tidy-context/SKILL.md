---
name: tidy-context
description: Review what OpenPurpose holds for a project and tidy it with the person's agreement: archive duplicates and outdated rules, move misfiled ones, correct or retire scopes, and refresh the project summary. Use when someone asks to tidy, clean up, review or maintain their OpenPurpose content, or when get_context feels long or contradicts itself.
---

# Tidy the context

Over time the context agents get drifts: rules repeat each other, a learning was filed in the wrong place, a scope points at a folder that moved, the summary still describes last year's project. Every agent pays for that on every task. The goal: each rule says one thing, once, in the place where it applies, and the project's name, summary and scopes match the code as it is today.

Change nothing before the person has seen the plan. Archiving and moving keep history, and a person can restore what you archived, but they still decide.

## 1. Read what is there

Call `get_context` with `remote_url`, `project` from `.openpurpose.json` if it exists, `path: "."`, `full: true` and `task: "tidy the project context"`. `full` sends every section in full, so you can compare them.

Call `list_scopes` with the project. Note each scope's paths, stacks and `rules` count, and the proposals still `pending`: leave those to their reviewers.

For each scope with rules, call `get_context` with a path inside it (or `scopes: ["<slug>"]`) to read its rules.

## 2. Check them against the code

Look for:

- **Duplicates**: two sections that say the same thing. Keep the clearer one, in the most general place where it holds.
- **Contradictions**: two rules that disagree. Ask the person which one holds; don't guess.
- **Outdated rules**: a rule about a library, command, folder or service the code no longer has. Check the code before you call it outdated.
- **Misfiled rules**: a learning that became a standing guideline, a glossary term inside the guidelines, a rule in the project that only holds in one folder (or the other way round).
- **Scopes that don't fit**: paths that match no file any more (check each with `git ls-files -- '<glob>' | wc -l`), a stack the code no longer uses, two scopes for the same part, a name that says where the code is instead of what it is.
- **The project's name and summary**: does the summary say, in one sentence, what the project does and for whom? Does it match the purpose?

## 3. Show the plan

Show a short list, grouped by action, one line per change with its reason:

- archive: section or scope, and why (repeats X, the folder was deleted);
- move: section, from where to where;
- fix: scope paths or stacks, from what to what; or a section's wording;
- summary: the current one and the one you suggest;
- questions: contradictions only the person can settle.

Ask: "Shall I make these changes?" Wait for the answer, and drop what they disagree with.

## 4. Make the changes

- Outdated or repeated section: `archive_section`, with the reason.
- Section in the wrong document: `move_section` to the right document's `[d:…]` id. For a rule that belongs in a scope, move it to that scope's Guidelines.
- Section that needs new wording: `update_section` with the complete new body.
- Scope with wrong paths, stacks, name or description: `update_scope`. Paths and stacks replace the current lists; with new paths, send `matching_files`, the number of files they match.
- Scope that no longer fits: first move the rules worth keeping with `move_section`, then `archive_scope`.
- Summary or name: `update_project`. Send `summary: ""` to have it follow the purpose's first sentence again.

Locked sections can't be changed: list them for the person instead.

## 5. Wrap up

Call `get_context` with `path: "."` again and check that it is shorter and consistent.

Tell the person in a few lines what changed right away, what waits for approval in the **Inbox**, and which questions are still open.

Done when every change the person agreed to is made or proposed, and they know where to approve it.
