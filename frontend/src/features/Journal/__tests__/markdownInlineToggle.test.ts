/* eslint-env jest */
import { describe, expect, it } from '@jest/globals';

import {
  INLINE_DELIMITERS,
  INLINE_STYLES,
  parseJournalMarkdown,
  sameStyling,
  sourceToUtf16,
  sourceToVisible,
  utf16ToSource,
  type CharacterFormat,
  type DelimitedStyle,
  type InlineStyle,
  type JournalMarkdownDocument,
} from '../journalMarkdown';
import type { MarkdownEdit } from '../markdownEditing';
import { inlineStyleActive, toggleInlineStyle } from '../markdownInlineToggle';

import { CORPUS } from './fixtures/journalMarkdownCorpus';

/** Every style the action toggles, read from the table so a new one is tested as it lands. */
const STYLES = Object.keys(INLINE_DELIMITERS) as DelimitedStyle[];

type Selection = { start: number; end: number };

/** The UTF-16 selection covering ``needle``'s first occurrence in ``body``. */
function around(body: string, needle: string): { start: number; end: number } {
  const start = body.indexOf(needle);
  return { start, end: start + needle.length };
}

/** Visible code points inside a UTF-16 selection of ``text``, with their formats. */
function selectedContent(text: string, selection: { start: number; end: number }) {
  const document = parseJournalMarkdown(text);
  const chars = Array.from(text);
  const low = Array.from(text.slice(0, selection.start)).length;
  const high = Array.from(text.slice(0, selection.end)).length;
  return (
    chars
      .slice(low, high)
      .map((char, offset) => ({ char, format: document.formats[low + offset]! }))
      // A line feed between two wrapped lines is never inside a pair; everything
      // else that is visible is the content the writer selected.
      .filter((entry) => entry.format.visible && entry.char !== '\n')
  );
}

describe('toggleInlineStyle -- wrapping a selection', () => {
  it.each(STYLES)('wraps a selected word in the %s delimiters the parser reads', (style) => {
    const { open, close } = INLINE_DELIMITERS[style];
    const body = 'a word here';
    const edit = toggleInlineStyle(body, around(body, 'word'), style);

    expect(edit).toEqual({
      text: `a ${open}word${close} here`,
      selection: { start: 2 + open.length, end: 2 + open.length + 4 },
    });
    const content = selectedContent(edit!.text, edit!.selection!);
    expect(content.map((entry) => entry.char).join('')).toBe('word');
    expect(content.every((entry) => entry.format[style])).toBe(true);
  });

  it('emits underline with the owner-ruled <u>…</u> tag, never ==', () => {
    const edit = toggleInlineStyle('say it', { start: 4, end: 6 }, 'underline');
    expect(edit?.text).toBe('say <u>it</u>');
  });

  it('trims whitespace off both edges before wrapping', () => {
    const body = 'a  word  b';
    expect(toggleInlineStyle(body, { start: 1, end: 8 }, 'bold')).toEqual({
      text: 'a  **word**  b',
      selection: { start: 5, end: 9 },
    });
  });

  it('returns null for a selection of nothing but whitespace', () => {
    expect(toggleInlineStyle('a   b', { start: 1, end: 4 }, 'bold')).toBeNull();
  });

  it('snaps a mid-word italic selection out to the word so it parses as italic', () => {
    const body = 'go forward now';
    const edit = toggleInlineStyle(body, around(body, 'ward'), 'italic');

    expect(edit).toEqual({ text: 'go _forward_ now', selection: { start: 4, end: 11 } });
    expect(parseJournalMarkdown(edit!.text).formats[4]).toMatchObject({ italic: true });
  });

  it.each([
    ['bold', 'for**ward**', { start: 5, end: 9 }],
    ['underline', 'for<u>ward</u>', { start: 6, end: 10 }],
  ] as [DelimitedStyle, string, Selection][])(
    'does not snap %s, which the dialect reads mid-word',
    (style, text, selection) => {
      const body = 'forward';
      expect(toggleInlineStyle(body, around(body, 'ward'), style)).toEqual({ text, selection });
    },
  );

  it('wraps each selected line separately, leaving block prefixes outside', () => {
    const body = '- one\n- two';
    expect(toggleInlineStyle(body, { start: 0, end: body.length }, 'bold')).toEqual({
      text: '- **one**\n- **two**',
      selection: { start: 4, end: 17 },
    });
  });

  it('absorbs a same-style span the selection overlaps instead of nesting it', () => {
    const body = '**a b** c';
    expect(toggleInlineStyle(body, around(body, 'b** c'), 'bold')?.text).toBe('**a b c**');
  });

  it('wraps across another style without disturbing it', () => {
    const body = 'x *a* y';
    const edit = toggleInlineStyle(body, { start: 2, end: 5 }, 'underline');
    // The selection's hidden edges are trimmed, so the new pair wraps the content.
    expect(edit?.text).toBe('x *<u>a</u>* y');
    expect(parseJournalMarkdown(edit!.text).formats[6]).toMatchObject({
      bold: true,
      underline: true,
    });
  });

  it('keeps UTF-16 selections exact after an astral prefix', () => {
    const body = '\u{1F600} bold';
    const edit = toggleInlineStyle(body, { start: 3, end: 7 }, 'bold');
    expect(edit).toEqual({ text: '\u{1F600} **bold**', selection: { start: 5, end: 9 } });
  });

  it('refuses a wrap the parser would not read, rather than corrupting the source', () => {
    // The closing delimiter would sit after a backslash and be escaped.
    expect(toggleInlineStyle('a\\ b', { start: 0, end: 2 }, 'bold')).toBeNull();
  });
});

describe('INLINE_DELIMITERS', () => {
  it.each(STYLES)('spells a %s pair the parser reads as that style', (style) => {
    const { open, close } = INLINE_DELIMITERS[style];
    const document = parseJournalMarkdown(`${open}a${close}`);
    expect(document.formats[Array.from(open).length]).toMatchObject({
      visible: true,
      [style]: true,
    });
    expect(document.inlineSpans).toEqual([
      {
        start: 0,
        contentStart: Array.from(open).length,
        contentEnd: Array.from(open).length + 1,
        end: Array.from(`${open}a${close}`).length,
        style,
      },
    ]);
  });
});

describe('toggleInlineStyle -- unwrapping', () => {
  it.each([
    ['*x*', 'x'],
    ['**x**', 'x'],
    ['__x__', 'x'],
  ])('removes exactly the delimiters of %j, whatever their width', (body, expected) => {
    expect(toggleInlineStyle(body, around(body, 'x'), 'bold')).toEqual({
      text: expected,
      selection: { start: 0, end: 1 },
    });
  });

  it.each(STYLES)('unwraps a %s span whose content is selected', (style) => {
    const { open, close } = INLINE_DELIMITERS[style];
    const body = `a ${open}word${close} b`;
    expect(toggleInlineStyle(body, around(body, 'word'), style)).toEqual({
      text: 'a word b',
      selection: { start: 2, end: 6 },
    });
  });

  it('unwraps a span when the selection includes its delimiters', () => {
    expect(toggleInlineStyle('**bold**', { start: 0, end: 8 }, 'bold')?.text).toBe('bold');
  });

  it('removes only the inner italic pair of *_x_*', () => {
    expect(toggleInlineStyle('*_x_*', { start: 2, end: 3 }, 'italic')).toEqual({
      text: '*x*',
      selection: { start: 1, end: 2 },
    });
  });

  it('removes only the outer bold pair of *_x_*', () => {
    expect(toggleInlineStyle('*_x_*', { start: 2, end: 3 }, 'bold')?.text).toBe('_x_');
  });

  it('wraps rather than unwraps when only part of the selection is styled', () => {
    const body = '**a** b';
    expect(toggleInlineStyle(body, { start: 0, end: body.length }, 'bold')?.text).toBe('**a b**');
  });
});

describe('toggleInlineStyle -- a collapsed caret', () => {
  it.each(STYLES)('inserts an empty %s pair with the caret between', (style) => {
    const { open, close } = INLINE_DELIMITERS[style];
    const edit = toggleInlineStyle('say ', { start: 4, end: 4 }, style);
    expect(edit).toEqual({
      text: `say ${open}${close}`,
      selection: { start: 4 + open.length, end: 4 + open.length },
    });
    // The next typed character takes the style.
    const typed = `say ${open}x${close}`;
    expect(parseJournalMarkdown(typed).formats[4 + Array.from(open).length]![style]).toBe(true);
  });

  it.each(STYLES)('removes an empty %s pair the caret sits between', (style) => {
    const { open, close } = INLINE_DELIMITERS[style];
    const caret = 4 + open.length;
    expect(toggleInlineStyle(`say ${open}${close}`, { start: caret, end: caret }, style)).toEqual({
      text: 'say ',
      selection: { start: 4, end: 4 },
    });
  });

  it('unwraps the span a caret sits inside', () => {
    expect(toggleInlineStyle('a **bold** b', { start: 6, end: 6 }, 'bold')).toEqual({
      text: 'a bold b',
      selection: { start: 4, end: 4 },
    });
  });

  it('unwraps the innermost same-style span holding the caret', () => {
    expect(toggleInlineStyle('_a *b* c_', { start: 4, end: 4 }, 'bold')?.text).toBe('_a b c_');
  });

  it('declines to unwrap a span nested inside another of the same style', () => {
    // '*a **b** c*': "b" stays bold through the outer pair whichever pair goes,
    // so the only honest answer is a no-op rather than collateral unbolding.
    expect(toggleInlineStyle('*a **b** c*', { start: 5, end: 5 }, 'bold')).toBeNull();
  });

  it('declines a mid-word italic caret, where no typed text could parse as italic', () => {
    expect(toggleInlineStyle('forward', { start: 3, end: 3 }, 'italic')).toBeNull();
  });
});

describe('toggleInlineStyle -- code (#3255)', () => {
  it('refuses a selection holding a line feed: a code span is one line', () => {
    expect(toggleInlineStyle('one\ntwo', { start: 0, end: 7 }, 'code')).toBeNull();
    expect(toggleInlineStyle('one\ntwo', { start: 0, end: 4 }, 'code')).toBeNull();
    expect(toggleInlineStyle('one\ntwo', { start: 0, end: 3 }, 'code')?.text).toBe('`one`\ntwo');
  });

  it('takes a tag and a bare address in as plain characters, and gives them back', () => {
    const body = 'see #tag https://x.org ok';
    const on = toggleInlineStyle(body, { start: 0, end: body.length }, 'code');
    expect(on?.text).toBe('`see #tag https://x.org ok`');
    expect(toggleInlineStyle(on!.text, on!.selection!, 'code')).toEqual({
      text: body,
      selection: { start: 0, end: body.length },
    });
  });

  it('lets what the backticks held be read again when they come off', () => {
    expect(toggleInlineStyle('a `*x*` b', { start: 4, end: 4 }, 'code')?.text).toBe('a *x* b');
    expect(toggleInlineStyle('a `*x*` b', { start: 3, end: 6 }, 'code')?.text).toBe('a *x* b');
  });

  it('refuses to come off when that would restyle the text outside it', () => {
    expect(toggleInlineStyle('*a `b* c` d', { start: 5, end: 5 }, 'code')).toBeNull();
  });

  it('refuses a selection holding another style’s delimiters, which it would lay bare', () => {
    expect(toggleInlineStyle('x **a** y', { start: 0, end: 9 }, 'code')).toBeNull();
  });
});

describe('toggleInlineStyle -- links and tags are left whole', () => {
  it.each<[string, Selection, DelimitedStyle, string | null]>([
    ['at [a b](https://x.org)', { start: 4, end: 5 }, 'bold', 'at [**a** b](https://x.org)'],
    ['see https://x.org', { start: 0, end: 17 }, 'bold', '**see https://x.org**'],
    ['see https://x.org', { start: 4, end: 17 }, 'highlight', 'see ==https://x.org=='],
    ['https://x.org/ab', { start: 14, end: 15 }, 'bold', null],
    ['https://x.org', { start: 13, end: 13 }, 'bold', null],
    ['say #grief', { start: 4, end: 10 }, 'strike', 'say ~~#grief~~'],
    ['say #grief', { start: 6, end: 10 }, 'bold', null],
  ])('on %j at %j, %s gives %j', (body, selection, style, expected) => {
    expect(toggleInlineStyle(body, selection, style)?.text ?? null).toBe(expected);
  });
});

describe('inlineStyleActive', () => {
  it('reports the style at a caret inside a span, and not just past it', () => {
    expect(inlineStyleActive('**a**', { start: 3, end: 3 }, 'bold')).toBe(true);
    // On the span's outer edge the caret still belongs to it: pressing Bold there
    // turns this span off, so the control shows it as on.
    expect(inlineStyleActive('**a**', { start: 5, end: 5 }, 'bold')).toBe(true);
    expect(inlineStyleActive('**a** ', { start: 6, end: 6 }, 'bold')).toBe(false);
    expect(inlineStyleActive('**a**', { start: 3, end: 3 }, 'italic')).toBe(false);
  });

  it('reports a range only when every selected content point carries the style', () => {
    expect(inlineStyleActive('**a** b', { start: 2, end: 3 }, 'bold')).toBe(true);
    expect(inlineStyleActive('**a** b', { start: 0, end: 7 }, 'bold')).toBe(false);
    expect(inlineStyleActive('  ', { start: 0, end: 2 }, 'bold')).toBe(false);
  });
});

/** What is wrong with one toggle's result, in words, or null when nothing is. */
type Judge = (body: string, selection: Selection, style: DelimitedStyle) => string | null;

/** Every selection of a body, carets included, in UTF-16 units. */
function everySelection(body: string): Selection[] {
  return Array.from({ length: body.length + 1 }, (_, start) =>
    Array.from({ length: body.length + 1 - start }, (__, width) => ({ start, end: start + width })),
  ).flat();
}

/**
 * The first fault ``judge`` finds over every selection of ``body`` in every
 * style, or null. One sweep of the corpus is some 55,000 toggles, each judged
 * character by character, and a Jest ``expect`` costs far more than the
 * comparison it wraps. So the judges compare in plain code, and each test
 * asserts once, on what this returns (#4095).
 */
function firstFault(body: string, judge: Judge): string | null {
  const selections = everySelection(body);
  for (const style of STYLES) {
    for (const selection of selections) {
      const fault = judge(body, selection, style);
      if (fault != null) {
        return `${style} over ${selection.start}-${selection.end} of ${JSON.stringify(body)}: ${fault}`;
      }
    }
  }
  return null;
}

/** A toggle either refuses, or leaves the selected content wholly on or wholly off. */
const halfStyled: Judge = (body, selection, style) => {
  const edit = toggleInlineStyle(body, selection, style);
  // A range inside one surrogate pair is a collapsed caret in source terms.
  if (edit == null || utf16ToSource(body, selection.start) === utf16ToSource(body, selection.end)) {
    return null;
  }
  const wanted = !inlineStyleActive(body, selection, style);
  const content = selectedContent(edit.text, edit.selection!);
  if (content.length === 0) return `selects nothing in ${JSON.stringify(edit.text)}`;
  return content.every((entry) => entry.format[style] === wanted)
    ? null
    : `is not wholly ${wanted ? 'on' : 'off'} in ${JSON.stringify(edit.text)}`;
};

describe('toggleInlineStyle -- the parse postcondition, over the corpus', () => {
  /**
   * Every selection of every corpus body, for every style: the result is
   * either a refusal or source whose selected content ALL carries the style
   * (a wrap) or NONE of it does (an unwrap). No third outcome exists.
   */
  it.each(CORPUS)('never leaves %j half-styled', (body) => {
    expect(firstFault(body, halfStyled)).toBeNull();
  });

  it('keeps every returned selection on code-point boundaries', () => {
    const body = '\u{1F600}a \u{1F600}b';
    for (let end = 1; end <= body.length; end += 1) {
      const edit = toggleInlineStyle(body, { start: 0, end }, 'bold');
      if (edit == null) continue;
      for (const bound of [edit.selection!.start, edit.selection!.end]) {
        const points = Array.from(edit.text.slice(0, bound)).length;
        expect(sourceToUtf16(edit.text, points)).toBe(bound);
      }
    }
  });
});

/** A visible character with its format. */
interface VisibleCell {
  char: string;
  format: CharacterFormat;
}

/** The visible characters of a body, each with its format. */
function visibleCells(document: JournalMarkdownDocument): VisibleCell[] {
  return document.chars
    .map((char, index) => ({ char, format: document.formats[index]! }))
    .filter((cell) => cell.format.visible);
}

function spelling(cells: VisibleCell[]): string {
  return cells.map((cell) => cell.char).join('');
}

/**
 * What a code span may take from, or give back to, the text it covers: inside
 * backticks a tag or a bare address is only its characters.
 */
const CODE_MOVES: readonly InlineStyle[] = ['tag', 'link'];

/** The first character whose format is not the one ``allowed`` lets it have, in words. */
function firstMoved(
  before: VisibleCell[],
  after: VisibleCell[],
  allowed: (other: InlineStyle, index: number) => boolean,
): string | null {
  for (const [index, cell] of after.entries()) {
    const old = before[index]!.format;
    const moved = INLINE_STYLES.find(
      (other) => cell.format[other] !== old[other] && !allowed(other, index),
    );
    if (moved != null) {
      return `${moved} went ${cell.format[moved] ? 'on' : 'off'} at visible ${index} (${JSON.stringify(cell.char)})`;
    }
  }
  return null;
}

/** An inserted pair is judged by typing a probe character into it. */
function probeFault(
  before: VisibleCell[],
  edit: MarkdownEdit,
  style: DelimitedStyle,
): string | null {
  const at = edit.selection!.start;
  const probe = `${edit.text.slice(0, at)}x${edit.text.slice(at)}`;
  const document = parseJournalMarkdown(probe);
  const x = utf16ToSource(probe, at);
  const typed = document.formats[x]!;
  if (!typed.visible || !typed[style])
    return 'text typed into the new pair does not take the style';
  const typedAt = sourceToVisible(document, x);
  const after = visibleCells(document).filter((_, index) => index !== typedAt);
  if (spelling(after) !== spelling(before)) return `the text became ${JSON.stringify(probe)}`;
  return firstUnequal(before, after);
}

/** The first character whose whole format differs, a link's address included. */
function firstUnequal(before: VisibleCell[], after: VisibleCell[]): string | null {
  const at = after.findIndex(({ format }, index) => !sameStyling(format, before[index]!.format));
  return at === -1 ? null : `visible ${at} (${JSON.stringify(after[at]!.char)}) changed format`;
}

/** A range may move the style, and only on the characters the edit reports acting on. */
function rangeFault(
  before: VisibleCell[],
  after: VisibleCell[],
  document: JournalMarkdownDocument,
  edit: MarkdownEdit,
  style: DelimitedStyle,
): string | null {
  const low = sourceToVisible(document, utf16ToSource(edit.text, edit.selection!.start));
  const high = sourceToVisible(document, utf16ToSource(edit.text, edit.selection!.end));
  // A line feed between wrapped lines is never inside a pair.
  const isActed = (index: number): boolean =>
    index >= low && index < high && after[index]!.char !== '\n';
  const acted = after.filter((_, index) => isActed(index));
  if (acted.some((cell) => cell.format[style] !== acted[0]!.format[style])) {
    return 'the characters acted on do not agree';
  }
  const mayMove: readonly InlineStyle[] = style === 'code' ? [style, ...CODE_MOVES] : [style];
  return firstMoved(before, after, (other, index) => isActed(index) && mayMove.includes(other));
}

/**
 * An oracle independent of the implementation: whatever a toggle does, the
 * writer's visible text must survive it, and no character's formatting may
 * change except the requested style on the characters the edit reports acting
 * on.
 */
const collateralDamage: Judge = (body, selection, style) => {
  const edit = toggleInlineStyle(body, selection, style);
  if (edit == null) return null;
  // Taking backticks off lets their content be read again, which is judged apart.
  if (style === 'code' && inlineStyleActive(body, selection, style)) return null;
  const before = visibleCells(parseJournalMarkdown(body));
  const collapsed = utf16ToSource(body, selection.start) === utf16ToSource(body, selection.end);
  if (collapsed && Array.from(edit.text).length > Array.from(body).length) {
    return probeFault(before, edit, style);
  }
  const document = parseJournalMarkdown(edit.text);
  const after = visibleCells(document);
  // Only an empty pair the caret sat between may disappear.
  const { open, close } = INLINE_DELIMITERS[style];
  const kept =
    after.length === before.length
      ? spelling(before)
      : spelling(before).replace(`${open}${close}`, '');
  if (spelling(after) !== kept) return `the text became ${JSON.stringify(edit.text)}`;
  if (after.length !== before.length) return null;
  // A caret unwraps: the style may only come off, and nothing else may move.
  return collapsed
    ? firstMoved(before, after, (other, index) => other === style && !after[index]!.format[style])
    : rangeFault(before, after, document, edit, style);
};

describe('toggleInlineStyle -- never damages the source around it', () => {
  it.each([
    ['**ab**', 6, 'bold', 'ab', 2],
    ['_ab_', 4, 'italic', 'ab', 2],
    ['**ab**', 0, 'bold', 'ab', 0],
    ['<u>ab</u>', 1, 'underline', 'ab', 0],
    ['<u>ab</u>', 2, 'underline', 'ab', 0],
    ['<u>ab</u>', 6, 'underline', 'ab', 2],
    ['<u>ab</u>', 7, 'underline', 'ab', 2],
    ['a <u>b</u>', 2, 'underline', 'a b', 2],
  ] as [string, number, DelimitedStyle, string, number][])(
    'treats a caret on or in the delimiters of %j (at %i) as in its %s span, and unwraps it',
    (body, caret, style, text, landed) => {
      expect(toggleInlineStyle(body, { start: caret, end: caret }, style)).toEqual({
        text,
        selection: { start: landed, end: landed },
      });
    },
  );

  it('steps a caret out of another style’s tag before opening a pair', () => {
    expect(toggleInlineStyle('<u>ab</u>', { start: 1, end: 1 }, 'bold')).toEqual({
      text: '****<u>ab</u>',
      selection: { start: 2, end: 2 },
    });
    expect(toggleInlineStyle('<u>ab</u>', { start: 7, end: 7 }, 'bold')).toEqual({
      text: '<u>ab</u>****',
      selection: { start: 11, end: 11 },
    });
  });

  it.each([
    ['x **ab** y', { start: 4, end: 7 }, 'underline', 'x **<u>ab</u>** y'],
    ['x<u>ab</u>', { start: 2, end: 6 }, 'italic', 'x<u>_ab_</u>'],
    ['x<u>ab</u>', { start: 4, end: 8 }, 'bold', 'x<u>**ab**</u>'],
    ['x **ab**', { start: 3, end: 6 }, 'italic', 'x **_ab_**'],
  ] as [string, Selection, DelimitedStyle, string][])(
    'trims a range edge inside %j\u2019s delimiters back to the content before wrapping',
    (body, selection, style, text) => {
      expect(toggleInlineStyle(body, selection, style)?.text).toBe(text);
    },
  );

  it.each([
    ['a <u>b c', { start: 7, end: 8 }, 'underline'],
    ['a _b c', { start: 5, end: 6 }, 'italic'],
  ] as [string, Selection, DelimitedStyle][])(
    'refuses a wrap of %j that an unmatched delimiter on the line would capture',
    (body, selection, style) => {
      expect(toggleInlineStyle(body, selection, style)).toBeNull();
    },
  );

  const SWEEP = [
    '**ab**',
    '_ab_',
    '<u>ab</u>',
    '**a** _b_ <u>c</u>',
    '*_<u>x</u>_*',
    'a <u>b c',
    'a _b c',
    'x **ab** y',
    'x<u>ab</u>',
    '*a **b** c*',
    '- **a** b\n> _c_',
    '~~a~~ ==b c',
    '==a== `b` #c',
    '`*a*` b',
    '[a](https://x.y) b',
    'https://x.y #a',
  ];

  it.each(SWEEP)(
    'leaves every other character of %j as it was, for every caret and range',
    (body) => {
      expect(firstFault(body, collateralDamage)).toBeNull();
    },
  );

  it.each(CORPUS)('leaves every other character of corpus body %j as it was', (body) => {
    expect(firstFault(body, collateralDamage)).toBeNull();
  });
});
