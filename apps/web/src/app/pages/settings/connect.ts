import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { RouterLink } from '@angular/router';
import { CodeBlock, SectionHeader } from '@openstuff-dev/ui-angular';
import { Session } from '../../core/session';

// Keep in step with agent/AGENTS.snippet.md: a server test compares the two.
const AGENTS_SNIPPET = `## OpenPurpose (shared rules and learnings)

We keep our purpose, business logic, glossary, guidelines and learnings in
OpenPurpose, available through the \`openpurpose\` MCP server. Rules come in layers: our
organization, the project and the part of the code you are in (a repository, a folder
or a stack). More specific rules win.

1. Before you start a task, call \`get_context\` with \`remote_url\` (from
   \`git remote get-url origin\`), \`project\` from \`.openpurpose.json\` if that file
   exists, the \`path\` you work on, the \`task\` in one line and the nearest manifest
   (\`package.json\`, \`*.csproj\`, ...): its path and dependency names. When you move to
   another part of the repo, call it again; for the same path, send the \`stacks\` it
   returned instead of the manifest. Follow what it returns, including what it says
   to do next.
2. To set up OpenPurpose, describe this project or its parts, or tidy what is there,
   read the guide first with \`get_skill\`: \`init-openpurpose\`, \`describe-project\`,
   \`describe-organization\` or \`tidy-context\`.
3. When I correct you and the correction should apply next time, call
   \`propose_learning\`: one rule, stated positively, with the reason. Skip one-off
   preferences.
4. Each part of the code with rules of its own gets a scope. Check \`list_scopes\`
   before you call \`create_scope\`; fix a scope with \`update_scope\` instead of adding
   a second one. Keep the project's name and summary current with \`update_project\`.
5. Never try to change a section marked \`locked\`. Your edits to \`propose\` content
   become proposals a person reviews.
6. When you notice a real problem outside your task, don't fix it: call
   \`report_finding\`. Ask me before fixing a known finding.
7. Use \`get_api\` for exact endpoints and DTOs, and \`get_related\` for services linked
   with \`[[name]]\`. Link projects and domain terms with \`[[...]]\` when you write.
8. After every change you make in OpenPurpose, tell me in one line what you did and
   whether it waits in the Inbox.`;

@Component({
  selector: 'app-settings-connect',
  imports: [CodeBlock, RouterLink, SectionHeader],
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { class: 'settings-tab' },
  template: `
    <section>
      <header
        os-section-header
        title="Connect an agent"
        description="Any MCP client that supports streamable HTTP works: Claude Code, Cursor, VS Code, Codex and others."
      ></header>
      <ol class="steps">
        <li>
          <div>
            <h3>Get an agent token</h3>
            @if (session.adminsAnything) {
              <p>
                Create one agent per developer and tool under
                <a routerLink="/settings/people">People and agents</a>. The token decides which
                organization the agent works in.
              </p>
            } @else {
              <p>
                Ask an admin of {{ session.org()?.name ?? 'your organization' }} for an agent token.
                One per developer and tool keeps history readable.
              </p>
            }
          </div>
        </li>
        <li>
          <div>
            <h3>Add the server to your client</h3>
            <p>Claude Code:</p>
            <os-code-block [code]="claudeCommand" what="command" />
            <p>Other clients (mcp.json):</p>
            <os-code-block [code]="mcpJson" what="MCP config" />
          </div>
        </li>
        <li>
          <div>
            <h3>Tell agents to use it</h3>
            <p>
              Agents follow the server's instructions more reliably when the repository says so too.
              Add this to <code>AGENTS.md</code> or <code>CLAUDE.md</code>.
            </p>
            <os-code-block [code]="agentsSnippet" what="text for AGENTS.md" />
          </div>
        </li>
        <li>
          <div>
            <h3>Optional: take the guided first run</h3>
            <p>
              Ask your agent to <q>set up OpenPurpose in this repository</q>. It fetches the
              <code>init-openpurpose</code> skill from this server (<code>list_skills</code>,
              <code>get_skill</code>) and walks you through it: it connects the repository to a
              project, shows what an agent sees there and turns one rule you keep repeating into
              your first learning.
            </p>
          </div>
        </li>
        <li>
          <div>
            <h3>Optional: pin a repository to a project</h3>
            <p>
              OpenPurpose finds the project from the git remote. To override that, for example in a
              fork, add <code>.openpurpose.json</code> to the repository root. Each project page
              shows its own.
            </p>
            <os-code-block [code]="agentContext" what=".openpurpose.json" />
            <p>
              <a routerLink="/settings/test">Test a repository</a> to check what an agent there will
              get.
            </p>
          </div>
        </li>
      </ol>
    </section>
  `,
})
export class ConnectTab {
  protected readonly session = inject(Session);

  private readonly base = this.session.me()?.public_url ?? location.origin;
  readonly claudeCommand = `claude mcp add --transport http openpurpose ${this.base}/mcp \\\n  --header "Authorization: Bearer <agent token>"`;
  readonly mcpJson = JSON.stringify(
    {
      mcpServers: {
        openpurpose: {
          type: 'http',
          url: `${this.base}/mcp`,
          headers: { Authorization: 'Bearer <agent token>' },
        },
      },
    },
    null,
    2,
  );

  readonly agentsSnippet = AGENTS_SNIPPET;

  readonly agentContext = JSON.stringify(
    { project: `${this.session.org()?.slug ?? 'org'}/project-slug` },
    null,
    2,
  );
}
