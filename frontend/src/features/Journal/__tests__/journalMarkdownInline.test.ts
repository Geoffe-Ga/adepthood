/* eslint-env jest */
import { describe, expect, it } from '@jest/globals';

import {
  INLINE_STYLES,
  isLinkHref,
  linkDestination,
  markdownRuns,
  parseJournalMarkdown,
  serializeJournalMarkdown,
  type InlineStyle,
} from '../journalMarkdown';

/** A body as read mode shows it: each run's text, the styles it carries, and where it leads. */
function shown(body: string): [text: string, styles: string, href?: string][] {
  const document = parseJournalMarkdown(body);
  return markdownRuns(document, 0, document.chars.length).map((run) => {
    const styles = INLINE_STYLES.filter((style) => run[style]).join('+');
    return run.href == null ? [run.text, styles] : [run.text, styles, run.href];
  });
}

/** The text a body shows in one style, run by run. */
function textIn(style: InlineStyle, body: string): string[] {
  const document = parseJournalMarkdown(body);
  return markdownRuns(document, 0, document.chars.length)
    .filter((run) => run[style])
    .map((run) => run.text);
}

describe('the inline dialect (#3253)', () => {
  it('reads one of each on a line, hiding only their delimiters', () => {
    const body = 'I ~~hated~~ ==loved== the `quiet` at [the lake](https://example.org/lake) #rest';
    expect(shown(body)).toEqual([
      ['I ', ''],
      ['hated', 'strike'],
      [' ', ''],
      ['loved', 'highlight'],
      [' the ', ''],
      ['quiet', 'code'],
      [' at ', ''],
      ['the lake', 'link', 'https://example.org/lake'],
      [' ', ''],
      ['#rest', 'tag'],
    ]);
    expect(serializeJournalMarkdown(parseJournalMarkdown(body))).toBe(body);
  });

  const PAIRS: [style: InlineStyle, delimiter: string][] = [
    ['strike', '~~'],
    ['highlight', '=='],
    ['code', '`'],
  ];
  describe.each(PAIRS)('%s, spelled %s', (style, mark) => {
    it.each([
      ['an escaped opener', `a \\${mark}x${mark} b`],
      ['an escaped closer', `a ${mark}x\\${mark} b`],
      ['an opener followed by whitespace', `a ${mark} x${mark} b`],
      ['a closer preceded by whitespace', `a ${mark}x ${mark} b`],
      ['an empty pair', `a ${mark}${mark} b`],
      ['an unclosed opener', `a ${mark}x b`],
      ['a pair split across lines', `a ${mark}x\ny${mark} b`],
    ])('leaves %s as prose', (_rule, body) => {
      expect(textIn(style, body)).toEqual([]);
      expect(parseJournalMarkdown(body).formats.every((format) => format.visible)).toBe(true);
    });

    it('composes with bold around it', () => {
      expect(shown(`**${mark}x${mark}**`)).toEqual([['x', `bold+${style}`]]);
    });
  });

  it.each(['a ~x~ b', 'a =x= b', 'a ~~~x~~~ b', 'a ===x=== b', 'a ``x`` b', 'if a == b == c'])(
    'leaves %j alone: only the exact delimiter counts',
    (body) => {
      expect(shown(body)).toEqual([[body, '']]);
    },
  );

  it('reads nothing inside a code span', () => {
    expect(shown('`*not bold*`')).toEqual([['*not bold*', 'code']]);
    expect(shown('`#a ~~b~~ [c](https://x.org) https://y.org`')).toEqual([
      ['#a ~~b~~ [c](https://x.org) https://y.org', 'code'],
    ]);
    // A delimiter in code neither closes a pair outside it nor opens one.
    expect(shown('*a `b* c` d*')).toEqual([
      ['a ', 'bold'],
      ['b* c', 'bold+code'],
      [' d', 'bold'],
    ]);
  });
});

describe('links (#3253)', () => {
  it('styles only the text, and keeps the address on the span and the run', () => {
    const document = parseJournalMarkdown('at [the lake](https://x.org) now');
    expect(document.inlineSpans).toEqual([
      {
        start: 3,
        contentStart: 4,
        contentEnd: 12,
        end: 28,
        style: 'link',
        href: 'https://x.org',
      },
    ]);
    expect(document.formats[2]!.href).toBeNull();
    expect(document.formats[4]!.href).toBe('https://x.org');
    expect(document.formats[13]).toMatchObject({ visible: false, link: false, href: null });
  });

  it.each([
    'javascript:alert(1)',
    'JavaScript:alert(1)',
    'data:text/html,hi',
    'vbscript:x',
    'file:///etc/passwd',
    'ftp://x.org',
    'x.org',
    '//x.org',
    '/journal',
    'https:x.org',
    'https://',
    'https:///x',
    'mailto:',
    ' https://x.org',
    'https://x.org a',
    '',
  ])('never makes a link of (%s): the whole thing stays prose', (href) => {
    const document = parseJournalMarkdown(`[text](${href})`);
    expect(document.inlineSpans.filter((span) => span.contentStart > span.start)).toEqual([]);
    expect(document.formats.every((format) => format.visible)).toBe(true);
    expect(document.formats.slice(0, 6).some((format) => format.link)).toBe(false);
  });

  it.each([
    ['no address', '[text]'],
    ['an unclosed address', '[text](https://x.org'],
    ['a space before the address', '[text] (https://x.org)'],
    ['no text', '[](https://x.org)'],
    ['blank text', '[  ](https://x.org)'],
    ['an escaped bracket', '\\[text](https://x.org)'],
    ['a pair split across lines', '[te\nxt](https://x.org)'],
    ['a reference', '[text][1]'],
    ['an angle-bracket address', '<https://x.org>'],
  ])('leaves %s as prose: %j', (_rule, body) => {
    expect(textIn('link', body)).toEqual([]);
    expect(parseJournalMarkdown(body).formats.every((format) => format.visible)).toBe(true);
  });

  it('allows http, https and mailto, whatever their case', () => {
    expect(shown('[a](http://x.org)')).toEqual([['a', 'link', 'http://x.org']]);
    expect(shown('[a](HTTPS://x.org)')).toEqual([['a', 'link', 'HTTPS://x.org']]);
    expect(shown('[a](mailto:sam@x.org)')).toEqual([['a', 'link', 'mailto:sam@x.org']]);
  });

  it('balances brackets in the text and parentheses in the address', () => {
    expect(shown('[[1] a](https://x.org/b_(c))')).toEqual([
      ['[1] a', 'link', 'https://x.org/b_(c)'],
    ]);
  });

  it('does not nest: the inner link is the one that counts', () => {
    expect(shown('[a [b](https://x.org) c](https://y.org)')).toEqual([
      ['[a ', ''],
      ['b', 'link', 'https://x.org'],
      [' c](https://y.org)', ''],
    ]);
  });

  it('reads a link after brackets that never close, and inside ones that do', () => {
    expect(textIn('link', '[[ [a](https://x.org)')).toEqual(['a']);
    expect(textIn('link', '] [a](https://x.org) [b] [c](https://y.org)')).toEqual(['a', 'c']);
    expect(textIn('link', '[[a](https://x.org)] [[b] c](https://y.org)')).toEqual(['a', '[b] c']);
  });

  it('lets other styles into the text and none into the address', () => {
    expect(shown('[**a** b](https://x.org/_c_/~~d~~)')).toEqual([
      ['a', 'bold+link', 'https://x.org/_c_/~~d~~'],
      [' b', 'link', 'https://x.org/_c_/~~d~~'],
    ]);
  });

  it('keeps two links that touch apart, each with its own address', () => {
    expect(shown('[a](https://x.org)[b](https://y.org)')).toEqual([
      ['a', 'link', 'https://x.org'],
      ['b', 'link', 'https://y.org'],
    ]);
  });

  it('does not link an address again inside a link’s text', () => {
    const document = parseJournalMarkdown('[see https://x.org now](https://y.org)');
    expect(document.inlineSpans).toHaveLength(1);
    expect(shown('[see https://x.org now](https://y.org)')).toEqual([
      ['see https://x.org now', 'link', 'https://y.org'],
    ]);
  });
});

describe('bare web addresses (#3253)', () => {
  it.each([
    ['https://x.org', 'https://x.org'],
    ['http://x.org/a?b=c#d', 'http://x.org/a?b=c#d'],
    ['see https://x.org.', 'https://x.org'],
    ['see https://x.org, then', 'https://x.org'],
    ['see https://x.org).', 'https://x.org'],
    ['- https://x.org', 'https://x.org'],
    ['https://x.org/a_b_c and _d_', 'https://x.org/a_b_c'],
    ['**https://x.org**', 'https://x.org'],
    ['_https://x.org_ b', 'https://x.org'],
    ['==see https://x.org==, b', 'https://x.org'],
    ['~~https://x.org~~', 'https://x.org'],
    ['<u>https://x.org</u>', 'https://x.org'],
    ['**_https://x.org_**', 'https://x.org'],
    // Nothing opened a highlight, so the equals signs are the address's own.
    ['https://x.org/?a==', 'https://x.org/?a=='],
  ])('links the address in %j', (body, href) => {
    expect(textIn('link', body)).toEqual([href]);
    const span = parseJournalMarkdown(body).inlineSpans.find((each) => each.style === 'link');
    expect(span).toMatchObject({ href });
    // Nothing is hidden: the address is its own text.
    expect([span?.contentStart, span?.contentEnd]).toEqual([span?.start, span?.end]);
  });

  it.each(['xhttps://x.org', 'a=https://x.org', 'https://', 'https://...', 'www.x.org', 'https:'])(
    'leaves %j as prose',
    (body) => {
      expect(shown(body)).toEqual([[body, '']]);
    },
  );

  it('keeps the emphasis around an address, and none inside it', () => {
    expect(shown('**see https://x.org/*a**')).toEqual([
      ['see ', 'bold'],
      ['https://x.org/*a', 'bold+link', 'https://x.org/*a'],
    ]);
    expect(shown('https://x.org/_a_/b')).toEqual([
      ['https://x.org/_a_/b', 'link', 'https://x.org/_a_/b'],
    ]);
  });
});

describe('tags (#3253)', () => {
  it.each([
    ['#tag', '#tag'],
    ['a #tag b', '#tag'],
    ['a #tag.', '#tag'],
    ['#deep/er-tag_2!', '#deep/er-tag_2'],
    ['#épuisé', '#épuisé'],
    ['# #tag', '#tag'],
    ['- [ ] #tag', '#tag'],
    ['**#tag**', '#tag'],
    ['_#tag_ b', '#tag'],
  ])('reads the tag in %j', (body, tag) => {
    expect(textIn('tag', body)).toEqual([tag]);
  });

  it.each(['3#notatag', '#1st', '#', '##tag', '# tag', '####### seven', '\\#tag', 'a**#tag**'])(
    'reads no tag in %j',
    (body) => {
      expect(textIn('tag', body)).toEqual([]);
    },
  );

  it('hides nothing, and still leaves "# " to the heading', () => {
    expect(parseJournalMarkdown('a #tag').formats.every((format) => format.visible)).toBe(true);
    const heading = parseJournalMarkdown('# tag');
    expect(heading.blocks[0]!.kind).toBe('heading');
    expect(heading.inlineSpans).toEqual([]);
  });
});

describe('isLinkHref and linkDestination', () => {
  it('is an allow-list of schemes', () => {
    expect(isLinkHref('https://x.org')).toBe(true);
    expect(isLinkHref('mailto:sam@x.org')).toBe(true);
    expect(isLinkHref('javascript:alert(1)')).toBe(false);
    expect(isLinkHref('see https://x.org')).toBe(false);
    expect(isLinkHref('java\nscript:https://x.org')).toBe(false);
  });

  it.each([
    ['https://example.org/lake?a#b', 'example.org'],
    ['http://example.org:8080', 'example.org:8080'],
    ['https://bank.example@elsewhere.example/login', 'elsewhere.example'],
    ['https://elsewhere.example\\@bank.example', 'elsewhere.example'],
    ['https://elsewhere.example?@bank.example', 'elsewhere.example'],
    ['mailto:sam@x.org?subject=hi', 'sam@x.org'],
  ])('names where %j really goes', (href, destination) => {
    expect(linkDestination(href)).toBe(destination);
  });
});

describe('anchors over the inline dialect', () => {
  it('addresses the same code points across a link’s hidden address', () => {
    // An anchor from inside the link's text to the words after it, past an emoji.
    const body = '\u{1F30A} at [the lake](https://x.org) we swam';
    const chars = Array.from(body);
    const start = chars.indexOf('l');
    const end = chars.length - ' swam'.length;
    const document = parseJournalMarkdown(body);

    expect(chars.slice(start, end).join('')).toBe('lake](https://x.org) we');
    expect(markdownRuns(document, start, end).map((run) => [run.start, run.text])).toEqual([
      [start, 'lake'],
      [chars.lastIndexOf(')') + 1, ' we'],
    ]);
    expect(serializeJournalMarkdown(document)).toBe(body);
  });

  it('cuts an anchor inside a code span at exactly its own characters', () => {
    const document = parseJournalMarkdown('a `*b* c` d');
    expect(markdownRuns(document, 4, 7)).toEqual([
      expect.objectContaining({ start: 4, end: 7, text: 'b* ', code: true, bold: false }),
    ]);
  });
});
