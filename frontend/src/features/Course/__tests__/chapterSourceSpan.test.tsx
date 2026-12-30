/* eslint-env jest */
// #3661: a drag across a chapter comes back as exactly the Markdown it was
// drawn from. The trees are the ones react-native-web really renders through
// the reader's own rules, so a text that lost its place on the way fails here.
import { describe, expect, it, jest } from '@jest/globals';
import React from 'react';
import Markdown from 'react-native-markdown-display';
import renderer from 'react-test-renderer';

import {
  element,
  fromRendered,
  selecting,
  type FakeNode,
  type RenderedJson,
} from '../../Journal/__tests__/renderedDomTestKit';
import { chapterSourceSpan } from '../../Journal/renderedSourceSpan';
import { markdownRules } from '../ChapterReader';
import { chapterMarkdown } from '../quoteSource';

jest.mock('react-native', () => jest.requireActual('react-native-web'));
jest.mock('../../../api', () => ({ course: {}, promotions: {} }));

function chapter(markdown: string): FakeNode {
  let tree: { toJSON: () => RenderedJson | RenderedJson[] | null } | undefined;
  renderer.act(() => {
    tree = renderer.create(
      <Markdown rules={markdownRules} markdownit={chapterMarkdown}>
        {markdown}
      </Markdown>,
    );
  });
  const drawn = tree!.toJSON();
  return element({}, ...(drawn === null ? [] : [drawn].flat()).map((child) => fromRendered(child)));
}

/** The Markdown a drag from the start of ``from`` to the end of ``to`` would promote. */
function dragged(markdown: string, from: string, to = from): string | null {
  const root = chapter(markdown);
  const span = chapterSourceSpan(markdown, root, selecting(root, from, to));
  return span && Array.from(markdown).slice(span.start, span.end).join('');
}

describe('a highlighted passage of a chapter', () => {
  it('is the words themselves in plain prose, past an emoji', () => {
    expect(dragged('🎸 solo riff selected here.', 'riff selected')).toBe('riff selected');
  });

  it('is the copy that was highlighted when a sentence repeats', () => {
    const markdown = 'Breathe in. Rest.\n\nBreathe in. Rise.';
    const root = chapter(markdown);
    const span = chapterSourceSpan(markdown, root, selecting(root, 'Breathe in. Rise.'));
    expect(span).toEqual({ start: 19, end: 36 });
  });

  it('runs across bold words, a link, paragraphs and a list', () => {
    const markdown =
      'Some **bold** words, [a link](https://x.test) on.\n\nNext *here*.\n\n- First\n- Last one';
    expect(dragged(markdown, 'words', 'on.')).toBe('words, [a link](https://x.test) on.');
    expect(dragged(markdown, 'on.', 'Next ')).toBe('on.\n\nNext');
    expect(dragged(markdown, 'First', 'Last')).toBe('First\n- Last');
  });

  it('keeps a bold word whole when the drag runs over its closing mark', () => {
    expect(dragged('**Note** this well.', 'Note', ' this')).toBe('**Note** this');
  });

  it('is the straight quotes and full dots that were typed', () => {
    expect(dragged('He said "wait..." twice.', '“wait', '” twice')).toBe('"wait..." twice');
    // Three typed dots are one drawn character, so they come together.
    expect(dragged('He said "wait..." twice.', '“wait', '…')).toBe('"wait...');
  });

  it('is read from a table cell', () => {
    const markdown = '| Color | Feeling |\n| --- | --- |\n| Red | Power |';
    expect(dragged(markdown, 'Power')).toBe('Power');
  });

  it('is refused where its place is not known, and not cut short', () => {
    const markdown = 'See <https://x.test/a%20b> now';
    expect(dragged(markdown, 'See', ' now')).toBeNull();
    expect(dragged(markdown, 'now')).toBe('now');
  });

  it('is not offered in a chapter with another kind of line ending', () => {
    expect(dragged('One.\r\n\r\nTwo.', 'Two.')).toBeNull();
  });
});
