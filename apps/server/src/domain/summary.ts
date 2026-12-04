/** Placeholder text a new project's purpose starts with; it says nothing about the project. */
export const PURPOSE_PLACEHOLDER = '_Not written yet.';

const MAX = 200;

/** True when a purpose section has not been written yet. */
export function isPlaceholder(body: string): boolean {
  const t = body.trim();
  return !t || t.startsWith(PURPOSE_PLACEHOLDER);
}

/**
 * A one-line summary from a project purpose: its first sentence as plain text, at most 200
 * characters. Empty for a placeholder.
 */
export function summaryFrom(body: string): string {
  if (isPlaceholder(body)) return '';
  const paragraph: string[] = [];
  let fence = false;
  for (const raw of body.trim().split('\n')) {
    const line = raw.trim();
    if (line.startsWith('```')) {
      fence = !fence;
      continue;
    }
    if (fence || /^(#+\s|\||---+$)/.test(line)) continue;
    if (!line) {
      if (paragraph.length) break;
      continue;
    }
    paragraph.push(line.replace(/^(?:[-*+]|\d+[.)]|>)\s+/, ''));
  }
  const text = paragraph
    .join(' ')
    .replace(/\[\[([^\]|]+)\|([^\]]+)\]\]/g, '$2')
    .replace(/\[\[([^\]]+)\]\]/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/(\*\*|\*|`)(.+?)\1/g, '$2')
    // Underscores only at word edges: user_account_api stays as it is.
    .replace(/(?<!\w)(__|_)(?!\s)(.+?)(?<!\s)\1(?!\w)/g, '$2');
  // A sentence ends before a capital, so "e.g. 100" doesn't end it.
  const sentence = (/^.+?[.!?](?=\s+[\p{Lu}"'(]|$)/u.exec(text))?.[0] ?? text;
  if (sentence.length <= MAX) return sentence;
  const cut = sentence.slice(0, MAX - 1);
  return `${cut.slice(0, cut.lastIndexOf(' ') > 100 ? cut.lastIndexOf(' ') : cut.length)}…`;
}
