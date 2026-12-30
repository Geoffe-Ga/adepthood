/**
 * How a chapter shows a quote and where it came from: the quote in its box, its
 * source set apart inside the same box, and the author's own words outside it.
 */
import { describe, expect, it, jest } from '@jest/globals';
import { render, within } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet, type TextStyle } from 'react-native';

import type { ContentBody } from '../../../api';
import { editorialType, ink } from '../../../design/tokens';
import ChapterReader from '../ChapterReader';

const mockContentBody = jest.fn<(_id: number) => Promise<ContentBody>>();
jest.mock('../../../api', () => ({
  course: { contentBody: (id: number) => mockContentBody(id) },
}));

type Screen = ReturnType<typeof render>;

const openChapter = async (markdown: string): Promise<Screen> => {
  mockContentBody.mockResolvedValueOnce({
    title: 'Why Red Matters',
    content_type: 'chapter',
    body_markdown: markdown,
  });
  const screen = render(
    <ChapterReader source={{ kind: 'content', id: 1 }} fallbackTitle="x" onBack={jest.fn()} />,
  );
  await screen.findByTestId('reader-markdown');
  return screen;
};

const textStyle = (node: { props: { style?: unknown } }): TextStyle =>
  StyleSheet.flatten(node.props.style as TextStyle);

const INSIDE_THE_BOX = [
  '> Power without love is reckless.',
  '>',
  '> ~ Martin Luther King Jr., _Where Do We Go from Here_',
  '',
  'Red asks what your power serves.',
].join('\n');

const AFTER_THE_BOX = [
  '> To feel brave, act as if we were brave.',
  '',
  '~ William James',
  '',
  'Sometimes the best way is simply to begin.',
].join('\n');

describe('a quote in a chapter', () => {
  it('sets the source apart from the quote inside the same box', async () => {
    const screen = await openChapter(INSIDE_THE_BOX);
    const box = within(screen.getByTestId('chapter-quote'));

    const quote = textStyle(box.getByText('Power without love is reckless.'));
    expect(quote.fontStyle).toBe('italic');
    expect(quote.fontSize).toBe(editorialType.body.fontSize);

    const source = textStyle(
      within(box.getByTestId('chapter-quote-source')).getByText('~ Martin Luther King Jr., '),
    );
    expect(source.fontStyle).toBe('normal');
    expect(source.color).toBe(ink.soft);
  });

  it('keeps the title of the work in italics', async () => {
    const screen = await openChapter(INSIDE_THE_BOX);
    expect(textStyle(screen.getByText('Where Do We Go from Here')).fontStyle).toBe('italic');
  });

  it('leaves the explanation outside the box, in body text', async () => {
    const screen = await openChapter(INSIDE_THE_BOX);
    const explanation = 'Red asks what your power serves.';
    expect(within(screen.getByTestId('chapter-quote')).queryByText(explanation)).toBeNull();
    const style = textStyle(screen.getByText(explanation));
    expect(style.fontStyle).not.toBe('italic');
    expect(style.fontSize).toBe(editorialType.body.fontSize);
  });

  it('draws a source written just after the box inside it', async () => {
    const screen = await openChapter(AFTER_THE_BOX);
    const box = within(screen.getByTestId('chapter-quote'));
    expect(
      within(box.getByTestId('chapter-quote-source')).getByText('~ William James'),
    ).toBeTruthy();
    expect(box.queryByText('Sometimes the best way is simply to begin.')).toBeNull();
    expect(screen.getAllByText('~ William James')).toHaveLength(1);
  });

  it('gives each quote its own source', async () => {
    const screen = await openChapter(`${AFTER_THE_BOX}\n\n${INSIDE_THE_BOX}`);
    const sources = screen
      .getAllByTestId('chapter-quote')
      .map((box) => within(box).getAllByTestId('chapter-quote-source').length);
    expect(sources).toEqual([1, 1]);
  });

  it('keeps every paragraph of a longer quote apart from its source', async () => {
    const screen = await openChapter(
      '> Enlightenment does exist.\n>\n> It is possible to awaken.\n>\n> ~ Jack Kornfield',
    );
    const box = within(screen.getByTestId('chapter-quote'));
    for (const words of ['Enlightenment does exist.', 'It is possible to awaken.']) {
      expect(textStyle(box.getByText(words)).fontStyle).toBe('italic');
    }
    expect(textStyle(box.getByText('~ Jack Kornfield')).fontStyle).toBe('normal');
  });

  it('breaks verse where the poem does', async () => {
    const screen = await openChapter(
      '> The Perfect Way knows no difficulties\\\n> Except that it refuses to make preference.\n>\n> ~ Seng-ts’an',
    );
    const box = within(screen.getByTestId('chapter-quote'));
    // Two runs of text, each on a row of its own, not one run joined by a space.
    expect(box.getByText('The Perfect Way knows no difficulties')).toBeTruthy();
    expect(box.getByText('Except that it refuses to make preference.')).toBeTruthy();
    expect(box.getByTestId('chapter-quote-source')).toBeTruthy();
  });

  it('accepts an em dash before the source', async () => {
    const screen = await openChapter('> Take the curriculum!\n>\n> — Ram Dass');
    expect(within(screen.getByTestId('chapter-quote-source')).getByText('— Ram Dass')).toBeTruthy();
  });

  it.each([
    ['a quote with no source', '> Take the curriculum!\n\nThe next paragraph.'],
    ['a box that is only a dashed line', '> — and then it was quiet.'],
    ['a dashed paragraph after the box', '> Take the curriculum!\n\n— and yet, we rest.'],
    ['a tilde paragraph with no quote before it', 'Some prose.\n\n~ 20 minutes a day'],
  ])('names no source for %s', async (_case, markdown) => {
    const screen = await openChapter(markdown);
    expect(screen.queryByTestId('chapter-quote-source')).toBeNull();
  });
});
