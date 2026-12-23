import { describe, expect, it } from 'vitest';
import { leadParagraph, parseDescription, plainDescription } from '../description.js';

const text = (line: { text: string }[]) => line.map((s) => s.text).join('');

describe('parseDescription', () => {
  it('keeps plain paragraphs and their line breaks', () => {
    expect(parseDescription('One\nTwo\n\nThree')).toEqual([
      { kind: 'paragraph', lines: [[{ text: 'One', bold: false }], [{ text: 'Two', bold: false }]] },
      { kind: 'paragraph', lines: [[{ text: 'Three', bold: false }]] },
    ]);
  });

  it('reads **bold** inside a line', () => {
    expect(parseDescription('Pays **20%** every month')).toEqual([
      {
        kind: 'paragraph',
        lines: [[{ text: 'Pays ', bold: false }, { text: '20%', bold: true }, { text: ' every month', bold: false }]],
      },
    ]);
  });

  it('reads a bold label line above its text, with markdown trailing spaces', () => {
    const [block] = parseDescription('**What is it?**  \r\nAn AI receptionist.');
    expect(block).toEqual({
      kind: 'paragraph',
      lines: [[{ text: 'What is it?', bold: true }], [{ text: 'An AI receptionist.', bold: false }]],
    });
  });

  it('groups -, * and • lines into one list', () => {
    const blocks = parseDescription('Why it converts\n- Cheap\n* **Fast** setup\n• No contract\nAfter');
    expect(blocks.map((b) => b.kind)).toEqual(['paragraph', 'list', 'paragraph']);
    const list = blocks[1]!;
    expect(list.kind === 'list' && list.items.map(text)).toEqual(['Cheap', 'Fast setup', 'No contract']);
    expect(list.kind === 'list' && list.items[1]![0]).toEqual({ text: 'Fast', bold: true });
  });

  it('shows a # heading as its own bold paragraph', () => {
    expect(parseDescription('## Who **it** is for ##\nFounders')).toEqual([
      { kind: 'paragraph', lines: [[{ text: 'Who it is for', bold: true }]] },
      { kind: 'paragraph', lines: [[{ text: 'Founders', bold: false }]] },
    ]);
  });

  it('leaves unpaired or spaced asterisks, a bare dash and #tags as typed', () => {
    for (const s of ['2 ** 3 ** 4', 'Half **done', 'A - B', '-', '#1 in sales', '5*', '****']) {
      expect(plainDescription(s)).toBe(s);
    }
  });

  it('returns no blocks for blank text', () => {
    expect(parseDescription(' \n\n ')).toEqual([]);
  });

  it('carries markup through as text', () => {
    expect(plainDescription('<img src=x onerror=alert(1)> **<b>hi</b>**')).toBe('<img src=x onerror=alert(1)> <b>hi</b>');
  });
});

describe('plainDescription', () => {
  it('drops the markers and keeps paragraph breaks', () => {
    expect(plainDescription('**What is it?**\nA tool.\n\n- One\n- **Two**\n\n### More')).toBe(
      'What is it?\nA tool.\n\n• One\n• Two\n\nMore',
    );
  });
});

describe('leadParagraph', () => {
  it('is the first paragraph of plain text', () => {
    expect(leadParagraph('A tool for teams.\nIt is fast.\n\nMore.')).toBe('A tool for teams. It is fast.');
  });

  it('skips a label line and a heading-only block', () => {
    expect(leadParagraph('**What is it?**\nAn AI receptionist.')).toBe('An AI receptionist.');
    expect(leadParagraph('## About\n\n- One\n\nThe **real** opening.')).toBe('The real opening.');
  });

  it('is null when there is no prose', () => {
    expect(leadParagraph('**Only a label**\n\n- One')).toBeNull();
    expect(leadParagraph('')).toBeNull();
  });
});
