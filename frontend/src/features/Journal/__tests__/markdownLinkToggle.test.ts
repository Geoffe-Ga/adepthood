/* eslint-env jest */
import { describe, expect, it } from '@jest/globals';

import { parseJournalMarkdown } from '../journalMarkdown';
import type { MarkdownEdit } from '../markdownEditing';
import { awaitsLinkHref, fillLinkHref, linkActive, toggleLink } from '../markdownLinkToggle';

import { CORPUS } from './fixtures/journalMarkdownCorpus';

const LINKED = 'at [the lake](https://x.org/a) now';

/** The visible text of a body. */
function visible(body: string): string {
  const { chars, formats } = parseJournalMarkdown(body);
  return chars.filter((_, index) => formats[index]!.visible).join('');
}

describe('toggleLink -- a selection', () => {
  it('wraps it and leaves the caret between the parentheses', () => {
    expect(toggleLink('at the lake now', { start: 3, end: 11 })).toEqual({
      text: 'at [the lake]() now',
      selection: { start: 14, end: 14 },
    });
  });

  it('trims edge whitespace, and keeps the caret exact past an emoji', () => {
    expect(toggleLink('\u{1F30A} the lake ', { start: 2, end: 12 })).toEqual({
      text: '\u{1F30A} [the lake]() ',
      selection: { start: 14, end: 14 },
    });
  });

  it('keeps the styles, tags and addresses in the text', () => {
    expect(toggleLink('a **b** #c', { start: 0, end: 10 })?.text).toBe('[a **b** #c]()');
    expect(toggleLink('https://x.org', { start: 0, end: 13 })?.text).toBe('[https://x.org]()');
  });

  it.each([
    ['blank space', 'a   b', { start: 1, end: 4 }],
    ['more than one line', 'one\ntwo', { start: 0, end: 7 }],
    ['part of another link, whose address would be lost', LINKED, { start: 0, end: 7 }],
    ['the inside of a code span', 'a `b c` d', { start: 3, end: 4 }],
    ['an unbalanced bracket', 'a ] b', { start: 0, end: 5 }],
    ['part of a bare address', 'https://x.org/abc', { start: 14, end: 16 }],
  ])('refuses %s', (_rule, body, selection) => {
    expect(toggleLink(body, selection)).toBeNull();
  });

  it('takes the link off when its text is selected, keeping the text selected', () => {
    expect(toggleLink(LINKED, { start: 4, end: 12 })).toEqual({
      text: 'at the lake now',
      selection: { start: 3, end: 11 },
    });
    // Part of the text is enough, and so are the hidden delimiters around it.
    expect(toggleLink(LINKED, { start: 5, end: 7 })?.text).toBe('at the lake now');
    expect(toggleLink(LINKED, { start: 3, end: 30 })?.text).toBe('at the lake now');
  });
});

describe('toggleLink -- a collapsed caret', () => {
  it.each([3, 6, 12, 20, 30])(
    'takes off the link the caret at %i is in or at the edge of',
    (at) => {
      expect(toggleLink(LINKED, { start: at, end: at })?.text).toBe('at the lake now');
    },
  );

  it('keeps the caret in the text it was in', () => {
    expect(toggleLink(LINKED, { start: 8, end: 8 })?.selection).toEqual({ start: 7, end: 7 });
  });

  it('leaves an address that was a link’s text to link itself', () => {
    const edit = toggleLink('[https://x.org](https://y.org)', { start: 4, end: 4 });
    expect(edit?.text).toBe('https://x.org');
  });

  it('opens an empty link in prose with the caret in its text, and takes it back', () => {
    const opened = toggleLink('say ', { start: 4, end: 4 });
    expect(opened).toEqual({ text: 'say []()', selection: { start: 5, end: 5 } });
    expect(toggleLink(opened!.text, opened!.selection!)).toEqual({
      text: 'say ',
      selection: { start: 4, end: 4 },
    });
  });

  it.each([
    ['a code span', 'a `b c` d', 4],
    ['a bare address', 'https://x.org/abc', 15],
  ])('refuses to open one inside %s', (_place, body, at) => {
    expect(toggleLink(body, { start: at, end: at })).toBeNull();
  });
});

/**
 * The body once a new link has its address, and a mark where it had no text --
 * less that mark, so that only the writer's own words are left to compare.
 */
function finish({ text, selection }: MarkdownEdit): string {
  const caret = selection!.start;
  const filled = fillLinkHref(text, caret, 'https://x.org');
  if (filled == null) return text;
  if (filled.selection!.start !== caret) return filled.text;
  const typed = `${filled.text.slice(0, caret)}\u2603${filled.text.slice(caret)}`;
  const document = parseJournalMarkdown(typed);
  expect(document.formats[document.chars.indexOf('\u2603')]).toMatchObject({ link: true });
  // The mark sat alone in its link, so the body is what is left without either.
  return typed.replace('[\u2603](https://x.org)', '');
}

describe('toggleLink -- over the corpus', () => {
  it.each(CORPUS)('never loses or restyles a word of %j', (body) => {
    for (let start = 0; start <= body.length; start += 1) {
      for (let end = start; end <= body.length; end += 1) {
        const edit = toggleLink(body, { start, end });
        if (edit == null) continue;
        // Off, the same words are left; on, they are once the link is finished.
        expect(visible(finish(edit))).toBe(visible(body));
      }
    }
  });
});

describe('linkActive', () => {
  it.each([
    [2, false],
    [3, true],
    [8, true],
    [30, true],
    [31, false],
  ])('for a caret at %i is %s', (at, active) => {
    expect(linkActive(LINKED, { start: at, end: at })).toBe(active);
  });

  it('for a range asks that all of it be a link’s text', () => {
    expect(linkActive(LINKED, { start: 4, end: 12 })).toBe(true);
    expect(linkActive(LINKED, { start: 0, end: 12 })).toBe(false);
    expect(linkActive('  ', { start: 0, end: 2 })).toBe(false);
  });

  it('is off on a bare address, which has no brackets to take off', () => {
    expect(linkActive('https://x.org', { start: 4, end: 4 })).toBe(false);
    expect(linkActive('https://x.org', { start: 0, end: 13 })).toBe(false);
  });
});

describe('fillLinkHref', () => {
  it('finishes a link waiting for its address and steps past it', () => {
    expect(fillLinkHref('at [a]() b', 7, 'https://x.org')).toEqual({
      text: 'at [a](https://x.org) b',
      selection: { start: 21, end: 21 },
    });
  });

  it('fills an empty link behind the caret, which stays in the text to come', () => {
    expect(fillLinkHref('[]()', 1, 'https://x.org')).toEqual({
      text: '[](https://x.org)',
      selection: { start: 1, end: 1 },
    });
  });

  it('escapes what would end the address early', () => {
    const filled = fillLinkHref('[a]()', 4, 'https://x.org/b)c(\\');
    expect(filled?.text).toBe('[a](https://x.org/b%29c%28%5C)');
    expect(visible(filled!.text)).toBe('a');
  });

  it.each([
    ['an address no link may lead to', '[a]()', 4, 'javascript:alert(1)'],
    ['a sentence', '[a]()', 4, 'see https://x.org'],
    ['a caret outside the parentheses', '[a]()', 5, 'https://x.org'],
    ['a link that has its address', '[a](https://y.org)', 4, 'https://x.org'],
    ['the start of the body', '', 0, 'https://x.org'],
  ])('refuses %s', (_rule, body, caret, href) => {
    expect(fillLinkHref(body, caret, href)).toBeNull();
  });

  it('awaits an address exactly where one can be filled in', () => {
    expect(awaitsLinkHref('[a]()', 4)).toBe(true);
    expect(awaitsLinkHref('[]()', 1)).toBe(true);
    expect(awaitsLinkHref('[a]()', 1)).toBe(false);
  });
});
