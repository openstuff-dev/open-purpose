## OpenPurpose (shared rules and learnings)

We keep our purpose, business logic, glossary, guidelines and learnings in
OpenPurpose, available through the `openpurpose` MCP server. Rules come in layers: our
organization, the project and the part of the code you are in (a repository, a folder
or a stack). More specific rules win.

1. Before you start a task, call `get_context` with `remote_url` (from
   `git remote get-url origin`), `project` from `.openpurpose.json` if that file
   exists, the `path` you work on, the `task` in one line and the nearest manifest
   (`package.json`, `*.csproj`, ...): its path and dependency names. When you move to
   another part of the repo, call it again; for the same path, send the `stacks` it
   returned instead of the manifest. Follow what it returns, including what it says
   to do next.
2. To set up OpenPurpose, describe this project or its parts, or tidy what is there,
   read the guide first with `get_skill`: `init-openpurpose`, `describe-project`,
   `describe-organization` or `tidy-context`.
3. When I correct you and the correction should apply next time, call
   `propose_learning`: one rule, stated positively, with the reason. Skip one-off
   preferences.
4. Each part of the code with rules of its own gets a scope. Check `list_scopes`
   before you call `create_scope`; fix a scope with `update_scope` instead of adding
   a second one. Keep the project's name and summary current with `update_project`.
5. Never try to change a section marked `locked`. Your edits to `propose` content
   become proposals a person reviews.
6. When you notice a real problem outside your task, don't fix it: call
   `report_finding`. Ask me before fixing a known finding.
7. Use `get_api` for exact endpoints and DTOs, and `get_related` for services linked
   with `[[name]]`. Link projects and domain terms with `[[...]]` when you write.
8. After every change you make in OpenPurpose, tell me in one line what you did and
   whether it waits in the Inbox.
