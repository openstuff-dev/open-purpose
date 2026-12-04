import { describe, expect, it } from 'vitest';
import { isPlaceholder, summaryFrom } from '../src/domain/summary.js';
import { scopeOverlaps } from '../src/domain/scopes.js';
import { SETUP_TASK } from '../src/service/context.js';

describe('summaryFrom', () => {
  it('takes the first sentence as plain text', () => {
    expect(
      summaryFrom('Plans **delivery routes** for [[term:Driver|drivers]]. Runs nightly.'),
    ).toBe('Plans delivery routes for drivers.');
    expect(summaryFrom('## What\n\n- Sends [invoices](https://x) e.g. 100 a day. More.')).toBe(
      'Sends invoices e.g. 100 a day.',
    );
  });

  it('keeps underscores inside identifiers', () => {
    expect(summaryFrom('Serves the user_account_api for _all_ apps.')).toBe(
      'Serves the user_account_api for all apps.',
    );
    expect(summaryFrom('Reads max_retry_count and __strong__ text.')).toBe(
      'Reads max_retry_count and strong text.',
    );
  });

  it('is empty for the placeholder of a new project', () => {
    const placeholder = '_Not written yet. Describe what the project does._';
    expect(isPlaceholder(placeholder)).toBe(true);
    expect(summaryFrom(placeholder)).toBe('');
    expect(summaryFrom('  ')).toBe('');
  });

  it('cuts a long sentence at a word', () => {
    const s = summaryFrom(`${'word '.repeat(60)}end.`);
    expect(s.length).toBeLessThanOrEqual(200);
    expect(s.endsWith('…')).toBe(true);
  });
});

describe('scopeOverlaps', () => {
  const scope = (slug: string, path_globs: string[], stacks: string[] = []) => ({
    id: slug,
    slug,
    name: slug,
    project_id: 'p',
    path_globs,
    stacks,
  });
  const web = scope('web', ['apps/web/**'], ['angular']);

  it('finds the same path or stack', () => {
    expect(scopeOverlaps({ path_globs: ['./apps/web/**'] }, [web])).toMatchObject([
      { kind: 'same', on: 'path "apps/web/**"' },
    ]);
    expect(scopeOverlaps({ stacks: ['Angular'] }, [web])).toMatchObject([
      { kind: 'same', on: 'stack "angular"' },
    ]);
  });

  it('tells a narrower scope from a wider one', () => {
    expect(scopeOverlaps({ path_globs: ['apps/web/src/app/**'] }, [web])).toMatchObject([
      { kind: 'inside' },
    ]);
    expect(scopeOverlaps({ path_globs: ['apps/**'] }, [web])).toMatchObject([{ kind: 'contains' }]);
    expect(scopeOverlaps({ path_globs: ['apps/server/**'] }, [web])).toEqual([]);
  });
});

describe('SETUP_TASK', () => {
  it('matches work on the project context, not ordinary coding tasks', () => {
    for (const task of [
      'set up OpenPurpose',
      'describe this project',
      'tidy the context of this repository',
      'update the project summary',
      'init-openpurpose',
    ])
      expect(SETUP_TASK.test(task), task).toBe(true);
    for (const task of [
      'fix variable scope bug in parser',
      'add summary row to invoice report',
      'clean up dead code',
      'set up CI caching',
      'describe the purpose field in the API docs',
    ])
      expect(SETUP_TASK.test(task), task).toBe(false);
  });
});
