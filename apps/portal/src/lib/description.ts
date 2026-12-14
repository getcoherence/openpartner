/**
 * Formatting for a program's marketplace description.
 *
 * Brands write it in a plain textarea, and often paste copy that carries
 * markdown: `**bold**`, `- bullets`, `## headings`. This reads that small
 * subset and nothing else, so the page shows the emphasis the brand meant
 * instead of the asterisks. It returns data, never HTML: the caller renders
 * elements, so a description can't inject markup.
 *
 * The marketing site keeps the same parser in src/lib/description.ts
 * (openpartner-marketing repo). Change both together.
 */

export interface DescriptionSpan {
  text: string;
  bold: boolean;
}

/** One line of text, split where the emphasis changes. */
export type DescriptionLine = DescriptionSpan[];

export type DescriptionBlock =
  /** Lines of one paragraph, shown with a line break between them. */
  | { kind: 'paragraph'; lines: DescriptionLine[] }
  | { kind: 'list'; items: DescriptionLine[] };

const BULLET = /^\s*[-*•]\s+(.*)$/;
const HEADING = /^\s*#{1,6}\s+(.*?)\s*#*\s*$/;
// The text inside can't start or end with a space, so "2 ** 3 ** 4" stays as typed.
const BOLD = /\*\*(\S(?:[^\n]*?\S)?)\*\*/g;

function spans(line: string, bold = false): DescriptionLine {
  if (bold) return [{ text: line.replace(BOLD, '$1'), bold: true }];
  const out: DescriptionLine = [];
  let last = 0;
  for (const m of line.matchAll(BOLD)) {
    const at = m.index ?? 0;
    if (at > last) out.push({ text: line.slice(last, at), bold: false });
    out.push({ text: m[1]!, bold: true });
    last = at + m[0].length;
  }
  if (last < line.length) out.push({ text: line.slice(last), bold: false });
  return out;
}

export function parseDescription(text: string): DescriptionBlock[] {
  const blocks: DescriptionBlock[] = [];
  let open: DescriptionBlock | null = null;
  const close = () => {
    open = null;
  };
  const add = (kind: DescriptionBlock['kind'], line: DescriptionLine) => {
    if (!open || open.kind !== kind) {
      open = kind === 'list' ? { kind, items: [] } : { kind, lines: [] };
      blocks.push(open);
    }
    if (open.kind === 'list') open.items.push(line);
    else open.lines.push(line);
  };

  for (const raw of text.replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trimEnd();
    if (!line.trim()) {
      close();
      continue;
    }
    const bullet = BULLET.exec(line);
    if (bullet && bullet[1]!.trim()) {
      add('list', spans(bullet[1]!.trim()));
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading && heading[1]) {
      close();
      add('paragraph', spans(heading[1], true));
      close();
      continue;
    }
    add('paragraph', spans(line.trim()));
  }
  return blocks;
}

/**
 * The description with the markers taken out, for places that show plain
 * text: clamped cards, the page's meta description, a tooltip. Paragraph
 * breaks are kept.
 */
export function plainDescription(text: string): string {
  return parseDescription(text)
    .map((b) =>
      b.kind === 'list'
        ? b.items.map((i) => `• ${i.map((s) => s.text).join('')}`).join('\n')
        : b.lines.map((l) => l.map((s) => s.text).join('')).join('\n'),
    )
    .join('\n\n');
}

/**
 * The opening sentence or two, as plain text, for a page's tagline. Skips a
 * heading that only labels what follows ("**What is it?**"), and lists.
 * Null when the description has no prose.
 */
export function leadParagraph(text: string): string | null {
  for (const b of parseDescription(text)) {
    if (b.kind !== 'paragraph') continue;
    const prose = b.lines.filter((l) => l.some((s) => !s.bold && s.text.trim()));
    if (prose.length === 0) continue;
    const from = b.lines.indexOf(prose[0]!);
    return b.lines
      .slice(from)
      .map((l) => l.map((s) => s.text).join(''))
      .join(' ')
      .trim();
  }
  return null;
}
