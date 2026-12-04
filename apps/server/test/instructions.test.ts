import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { ALL_TOOLS, SERVER_INSTRUCTIONS } from '../src/mcp.js';
import { getSkill, listSkills } from '../src/service/skills.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const read = (p: string) => readFile(path.join(root, p), 'utf8');

/** Words shaped like a tool name, e.g. get_context or create_scope. */
const VERBS =
  'get|list|create|update|add|archive|move|propose|report|resolve|dismiss|reply|revise|apply|register|read|search|restore';
const toolNames = (text: string) =>
  [...new Set(text.match(new RegExp(`\\b(?:${VERBS})_[a-z]+(?:_[a-z]+)*\\b`, 'g')) ?? [])];

/** The AGENTS snippet as the Connect page has it, with the template literal's escapes undone. */
async function connectPageSnippet(): Promise<string> {
  const source = await read('apps/web/src/app/pages/settings/connect.ts');
  const m = /const AGENTS_SNIPPET = `([\s\S]*?)(?<!\\)`;/.exec(source);
  if (!m) throw new Error('AGENTS_SNIPPET not found in connect.ts');
  return m[1].replace(/\\([`$\\])/g, '$1');
}

describe('agent instructions', () => {
  it('stay short enough that MCP clients pass them on whole', () => {
    // Some clients cut server instructions at a few kilobytes; the skills must not be what's lost.
    expect(SERVER_INSTRUCTIONS.length).toBeLessThan(1800);
  });

  it('name every skill, in the server instructions and in the AGENTS snippet', async () => {
    const snippet = await read('agent/AGENTS.snippet.md');
    for (const { name } of await listSkills()) {
      expect(SERVER_INSTRUCTIONS, name).toContain(`"${name}"`);
      expect(snippet, name).toContain(`\`${name}\``);
    }
  });

  it('name only tools the server offers', async () => {
    const texts: [string, string][] = [
      ['server instructions', SERVER_INSTRUCTIONS],
      ['AGENTS snippet', await read('agent/AGENTS.snippet.md')],
    ];
    for (const { name } of await listSkills()) texts.push([name, (await getSkill(name)).body]);
    for (const [where, text] of texts)
      for (const tool of toolNames(text)) expect(ALL_TOOLS, `${tool} in ${where}`).toContain(tool);
  });

  it('are the same on the Connect page as in agent/AGENTS.snippet.md', async () => {
    expect(await connectPageSnippet()).toBe((await read('agent/AGENTS.snippet.md')).trimEnd());
  });
});
