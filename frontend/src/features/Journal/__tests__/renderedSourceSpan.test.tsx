/* eslint-env jest */
// #3661: a drag across rendered words has to come back as exactly the source
// code points those words were drawn from. The trees here are the ones
// react-native-web really renders for a page and a letter, so a run that lost
// its source position on the way to the browser fails here.
import { describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import { Text } from 'react-native';
import renderer from 'react-test-renderer';

import HighlightedBody from '../HighlightedBody';
import { journalSourceSpan, letterSourceSpan, sourceStartProps } from '../renderedSourceSpan';

import {
  byTestID,
  element,
  fromRendered,
  pointAt,
  rangeOf,
  selecting,
  text,
  type FakeNode,
  type RenderedJson,
} from './renderedDomTestKit';

import type { Marginalia, PromotedQuote } from '@/api';

jest.mock('react-native', () => jest.requireActual('react-native-web'));

function rendered(node: React.JSX.Element): FakeNode {
  let tree: { toJSON: () => RenderedJson | RenderedJson[] | null } | undefined;
  renderer.act(() => {
    tree = renderer.create(node);
  });
  const drawn = tree!.toJSON();
  return element({}, ...(drawn === null ? [] : [drawn].flat()).map((child) => fromRendered(child)));
}

function note(body: string, words: string): Marginalia {
  const start = Array.from(body.slice(0, body.indexOf(words))).length;
  return {
    id: 4,
    kind: 'theme',
    anchor_start: start,
    anchor_end: start + Array.from(words).length,
    anchor_text: words,
  } as unknown as Marginalia;
}

function quoteOf(body: string, words: string): PromotedQuote {
  return { ...note(body, words), id: 5, pending: true, stale: false } as unknown as PromotedQuote;
}

function page(
  body: string,
  over: { notes?: Marginalia[]; quotes?: PromotedQuote[] } = {},
): FakeNode {
  const tree = rendered(
    <HighlightedBody
      body={body}
      notes={over.notes ?? []}
      quotes={over.quotes}
      onOpen={() => {}}
      onQuotePress={() => {}}
      onTaskPress={() => {}}
    />,
  );
  return byTestID(tree, 'journal-body-read');
}

/** The source words a selection over the rendered page would promote. */
function promoted(body: string, root: FakeNode, from: string, to = from): string | null {
  const span = journalSourceSpan(body, root, selecting(root, from, to));
  return span === null ? null : Array.from(body).slice(span.start, span.end).join('');
}

const E_ACUTE = 'e\u0301';

describe('journalSourceSpan', () => {
  it('counts code points past an emoji and a combining mark', () => {
    const body = `\u{1F338}\u{1F469}\u200D\u{1F33E} The caf${E_ACUTE} by the river`;
    const root = page(body);
    expect(journalSourceSpan(body, root, selecting(root, 'river'))).toEqual({
      start: Array.from(body).length - 'river'.length,
      end: Array.from(body).length,
    });
    expect(promoted(body, root, `caf${E_ACUTE}`)).toBe(`caf${E_ACUTE}`);
  });

  it('gives the plain words back when only bold words are chosen', () => {
    const body = 'One **bold word** here';
    expect(promoted(body, page(body), 'bold word')).toBe('bold word');
    expect(promoted(body, page(body), 'old', 'here')).toBe('old word** here');
  });

  it('keeps the hidden marks a selection runs through, and whole pairs at its edges', () => {
    const inside = 'One **bold word** here';
    expect(promoted(inside, page(inside), 'One', 'here')).toBe(inside);
    const leading = '<u>**Note**</u> this *well*';
    expect(promoted(leading, page(leading), 'Note', 'well')).toBe(leading);
  });

  it('maps the words of a link and a selection that runs past it', () => {
    const body = 'See [the map](https://example.com/m) first';
    const root = page(body);
    expect(promoted(body, root, 'the map')).toBe('the map');
    expect(promoted(body, root, 'See', 'first')).toBe(body);
    expect(promoted(body, root, 'the map', 'first')).toBe('[the map](https://example.com/m) first');
  });

  it('tells a repeated sentence from its first telling', () => {
    const body = 'I waited. Then rain.\nI waited. Then sun.';
    const root = page(body);
    const second = rangeOf(
      pointAt(root, 'I waited.', 'start', 1),
      pointAt(root, 'I waited.', 'end', 1),
    );
    const start = body.lastIndexOf('I waited.');
    expect(journalSourceSpan(body, root, second)).toEqual({ start, end: start + 9 });
  });

  it('spans two paragraphs with the blank line between them', () => {
    const body = 'First \u{1F338} thought.\n\nSecond thought.';
    expect(promoted(body, page(body), 'thought', 'Second')).toBe('thought.\n\nSecond');
  });

  it('spans blocks: a heading, a quotation and a list, whose drawn markers are not source', () => {
    const body = '# Title\n> said she\n- one\n- two\n1. three\n- [ ] four';
    const root = page(body);
    expect(promoted(body, root, 'Title', 'said')).toBe('Title\n> said');
    expect(promoted(body, root, 'one', 'two')).toBe('one\n- two');
    expect(promoted(body, root, 'three', 'four')).toBe('three\n- [ ] four');
    // From a marker: the nearest words the writer wrote.
    expect(promoted(body, root, '•', 'one')).toBe('one');
    expect(promoted(body, root, '•')).toBeNull();
  });

  it('maps words inside a margin note, a promoted quote and across their edges', () => {
    const body = 'The heron stood in the shallows until dusk';
    const root = page(body, {
      notes: [note(body, 'heron stood')],
      quotes: [quoteOf(body, 'until dusk')],
    });
    expect(promoted(body, root, 'stood')).toBe('stood');
    expect(promoted(body, root, 'The', 'heron')).toBe('The heron');
    expect(promoted(body, root, 'shallows', 'dusk')).toBe('shallows until dusk');
  });

  it('reads ends that land on an element instead of on its text', () => {
    const body = 'First line.\n# Middle\nLast line.';
    const root = page(body);
    const whole = rangeOf(
      { node: root, offset: 0 },
      { node: root, offset: root.childNodes.length },
    );
    expect(journalSourceSpan(body, root, whole)).toEqual({
      start: 0,
      end: Array.from(body).length,
    });
    // A triple-click ends at the start of the next block.
    const paragraph = rangeOf(pointAt(root, 'First', 'start'), {
      node: root.childNodes[1]!,
      offset: 0,
    });
    expect(journalSourceSpan(body, root, paragraph)).toEqual({ start: 0, end: 11 });
  });

  it('trims the spaces at both edges, and calls a selection of only spaces nothing', () => {
    const body = 'one  two  three';
    const root = page(body);
    const start = pointAt(root, 'one', 'end');
    const end = pointAt(root, 'three', 'start');
    expect(journalSourceSpan(body, root, rangeOf(start, end))).toEqual({ start: 5, end: 8 });
    expect(journalSourceSpan(body, root, rangeOf(start, pointAt(root, 'two', 'start')))).toBeNull();
  });
});

describe('letterSourceSpan', () => {
  const ESSAY = `\u{1F338} The caf${E_ACUTE} waits. It waits.\n\nThe light **changes**.`;
  const letter = () => rendered(<Text {...sourceStartProps(0)}>{ESSAY}</Text>).childNodes[0]!;

  it('maps a letter, whose one text is its own source', () => {
    const root = letter();
    const second = rangeOf(pointAt(root, 'waits.', 'start', 1), pointAt(root, 'light', 'end'));
    const span = letterSourceSpan(ESSAY, root, second)!;
    expect(Array.from(ESSAY).slice(span.start, span.end).join('')).toBe('waits.\n\nThe light');
    expect(span.start).toBe(ESSAY.lastIndexOf('waits.') - 1);
  });

  it('gives a letter its own characters, marks included', () => {
    const root = letter();
    const span = letterSourceSpan(ESSAY, root, selecting(root, '**changes**'))!;
    expect(Array.from(ESSAY).slice(span.start, span.end).join('')).toBe('**changes**');
  });
});

describe('a text with no source position', () => {
  it('maps to nothing', () => {
    const root = element({}, text('Saved'));
    expect(letterSourceSpan('Saved', root, selecting(root, 'Saved'))).toBeNull();
  });
});
