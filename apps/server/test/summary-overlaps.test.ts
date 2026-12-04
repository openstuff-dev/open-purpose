import { describe, expect, it } from 'vitest';
import { isPlaceholder, summaryFrom } from '../src/domain/summary.js';
import { scopeOverlaps } from '../src/domain/scopes.js';

describe('summaryFrom', () => {
  it('takes the first sentence as plain text', () => {
    expect(summaryFrom('Plans **delivery routes** for [[term:Driver|drivers]]. Runs nightly.')).toBe(
      'Plans delivery routes for drivers.',
    );
    expect(summaryFrom('## What\n\n- Sends [invoices](https://x) e.g. 100 a day. More.')).toBe(
      'Sends invoices e.g. 100 a day.',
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
