/* eslint-env jest */
/**
 * Every piece of text a chapter draws knows where it was typed (#3661).
 */
import { describe, expect, it } from '@jest/globals';
import { MarkdownIt } from 'react-native-markdown-display';

import type { SourcePlace } from '../../Journal/renderedSourceSpan';
import { chapterMarkdown } from '../quoteSource';

interface Token {
  type: string;
  content: string;
  meta: SourcePlace | null;
  children: Token[] | null;
}

/** Each drawn text of ``markdown`` beside the source it says it was typed as. */
function drawnAndTyped(markdown: string): [drawn: string, typed: string | null][] {
  const chars = Array.from(markdown);
  const tokens = chapterMarkdown.parse(markdown, {}) as unknown as Token[];
  return tokens
    .flatMap((token) => token.children ?? [])
    .filter(({ type }) => type === 'text' || type === 'code_inline')
    .map(({ content, meta }) => {
      const start = meta?.srcStart ?? null;
      if (start === null) return [content, null];
      const end = meta?.srcEnd ?? start + Array.from(content).length;
      return [content, chars.slice(start, end).join('')];
    });
}

/** The places alone, in the order drawn. */
function places(markdown: string): (number | null)[] {
  const tokens = chapterMarkdown.parse(markdown, {}) as unknown as Token[];
  return tokens
    .flatMap((token) => token.children ?? [])
    .filter(({ type, content }) => type === 'text' && content !== '')
    .map(({ meta }) => meta?.srcStart ?? null);
}

describe('where a chapter text was typed', () => {
  it('steps over hidden marks and a link address', () => {
    expect(drawnAndTyped('A **bold** and [a link](https://x.test/bold) after.')).toEqual([
      ['A ', 'A '],
      ['bold', 'bold'],
      [' and ', ' and '],
      ['a link', 'a link'],
      [' after.', ' after.'],
    ]);
    expect(places('A [red](https://x.test/(red) "red") red')).toEqual([0, 3, 35]);
  });

  it('tells a repeated sentence from its twin', () => {
    expect(places('Breathe in.\n\nBreathe in.')).toEqual([0, 13]);
  });

  it('counts code points, past emoji and combining marks', () => {
    expect(places('🌱🌱 **e\u0301clat**')).toEqual([0, 5]);
  });

  it('places headings, lists, quotes, table cells and hard-wrapped lines', () => {
    const markdown = [
      '# One',
      '',
      'Two',
      'three',
      '',
      '- four',
      '  1. five',
      '',
      '> six',
      '> seven',
      '',
      '| - | eight |',
      '| --- | --- |',
      '| - | nine |',
    ].join('\n');
    const words = ['One', 'Two', 'three', 'four', 'five', 'six', 'seven'];
    const cells = [markdown.indexOf('- | eight'), markdown.indexOf('eight')];
    const body = [markdown.lastIndexOf('- | nine'), markdown.indexOf('nine')];
    expect(places(markdown)).toEqual([
      ...words.map((word) => markdown.indexOf(word)),
      ...cells,
      ...body,
    ]);
  });

  it('takes a character the typographer drew back to what was typed', () => {
    expect(drawnAndTyped('"Wait..." she said -- it\'s (c) me')).toEqual([
      ['“Wait', '"Wait'],
      ['…', '...'],
      ['” she said ', '" she said '],
      ['–', '--'],
      [' it’s ', " it's "],
      ['©', '(c)'],
      [' me', ' me'],
    ]);
  });

  it('follows a run the typographer shortened', () => {
    expect(drawnAndTyped('Really????? Yes')).toEqual([
      ['Really???', 'Really???'],
      [' Yes', ' Yes'],
    ]);
  });

  it('takes an escape and an entity back to what was typed', () => {
    expect(drawnAndTyped('5 \\* 3 &amp; more')).toEqual([
      ['5 ', '5 '],
      ['*', '\\*'],
      [' 3 ', ' 3 '],
      ['&', '&amp;'],
      [' more', ' more'],
    ]);
  });

  it('places code, and what follows a picture', () => {
    expect(drawnAndTyped('Say `aum` ![alt (one)](red.png) then')).toEqual([
      ['Say ', 'Say '],
      ['aum', 'aum'],
      [' ', ' '],
      [' then', ' then'],
    ]);
  });

  it('says so when a text cannot be followed, and goes on past it', () => {
    // A bare address is drawn decoded, so its text is not in the source.
    const drawn = drawnAndTyped('See <https://x.test/a%20b> now');
    expect(drawn[0]).toEqual(['See ', 'See ']);
    expect(drawn[1]?.[1]).toBeNull();
    expect(drawn[2]).toEqual([' now', ' now']);
  });

  it('draws exactly the words the library draws', () => {
    const plain = MarkdownIt({ typographer: true });
    const words = (parser: typeof plain, markdown: string): string[] =>
      (parser.parse(markdown, {}) as unknown as Token[]).map((token) =>
        (token.children ?? []).map(({ content }) => content).join(''),
      );
    const markdown =
      '"a" --b c-- d--e ---- f...g?.... !!!!! x,,y (TM) \\: &copy; \'til **"q"** `--` _it\'s_';
    expect(words(chapterMarkdown, markdown)).toEqual(words(plain, markdown));
  });
});
