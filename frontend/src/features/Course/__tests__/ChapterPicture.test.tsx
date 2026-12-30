/**
 * The course's own pictures in the reader, through the real Markdown: found by
 * the address the chapter writes, sized before they load, and openable larger.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, within } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet, type ScaledSize, type ViewStyle } from 'react-native';

import type { ContentBody } from '../../../api';
import { surface } from '../../../design/tokens';
import { ENLARGED_MIN_WIDTH, PAGE_HEIGHT_FRACTION } from '../ChapterPicture';
import ChapterReader, { type ChapterReaderSource } from '../ChapterReader';

const mockBody = jest.fn<() => Promise<ContentBody>>();
const mockImage = jest.fn<(..._args: unknown[]) => Promise<string>>();
jest.mock('../../../api', () => ({
  course: {
    contentBody: () => mockBody(),
    siteResourceBody: () => mockBody(),
    stageIntroBody: () => mockBody(),
    contentImage: (...args: unknown[]) => mockImage('content', ...args),
    siteResourceImage: (...args: unknown[]) => mockImage('resource', ...args),
    stageIntroImage: (...args: unknown[]) => mockImage('intro', ...args),
  },
}));

const PICTURE = 'data:image/png;base64,AAAA';
const ALT = 'Inhabit (Do). Rising: OD Overcommitment, Rx Commitment.';
const WAVE = { id: '0123456789abcdef', src: 'assets/wave.png', width: 2000, height: 1000 };
const PHONE = { width: 390, height: 844, scale: 3, fontScale: 1 };
const LAPTOP = { width: 1440, height: 800, scale: 2, fontScale: 1 };

const PAGE: ContentBody = {
  title: 'The Wave',
  content_type: 'chapter',
  body_markdown: `Before.\n\n![${ALT}](assets/wave.png)\n\nAfter.\n`,
  images: [WAVE],
};

type Screen = ReturnType<typeof render>;

const open = async (
  source: ChapterReaderSource = { kind: 'content', id: 7 },
  page: ContentBody = PAGE,
): Promise<Screen> => {
  mockBody.mockResolvedValueOnce(page);
  const screen = render(<ChapterReader source={source} fallbackTitle="x" onBack={jest.fn()} />);
  await screen.findByText('After.');
  return screen;
};

const styleOf = (node: { props: { style?: unknown } }): ViewStyle =>
  StyleSheet.flatten(node.props.style as ViewStyle);

let windowSize: { mockReturnValue: (_size: ScaledSize) => unknown };

beforeEach(() => {
  mockImage.mockReset();
  mockImage.mockResolvedValue(PICTURE);
  const rn = require('react-native') as { useWindowDimensions: () => ScaledSize };
  windowSize = jest.spyOn(rn, 'useWindowDimensions');
  windowSize.mockReturnValue(PHONE);
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('a course picture', () => {
  it('is drawn whole on a white ground, described by its alt text', async () => {
    const screen = await open();

    const picture = await screen.findByLabelText(ALT);

    expect(picture.props.source).toEqual({ uri: PICTURE });
    expect(picture.props.accessibilityRole).toBe('image');
    expect(picture.props.resizeMode).toBe('contain');
    expect(styleOf(picture)).toMatchObject({
      width: '100%',
      aspectRatio: WAVE.width / WAVE.height,
      backgroundColor: surface.raised,
    });
  });

  it.each<[ChapterReaderSource, unknown[]]>([
    [{ kind: 'content', id: 7 }, ['content', 7, WAVE.id]],
    [{ kind: 'resource', slug: 'about' }, ['resource', 'about', WAVE.id]],
    [{ kind: 'intro', stageNumber: 2 }, ['intro', 2, WAVE.id]],
  ])('is fetched through the page that shows it: %j', async (source, expected) => {
    const screen = await open(source);
    await screen.findByLabelText(ALT);

    expect(mockImage.mock.calls).toEqual([expected]);
  });

  it('holds its space while it loads, so the words below never move', async () => {
    let arrive: (_address: string) => void = () => {};
    mockImage.mockReturnValueOnce(new Promise((resolve) => (arrive = resolve)));
    const screen = await open();
    const waiting = styleOf(screen.getByTestId('chapter-picture-waiting'));

    await act(async () => arrive(PICTURE));

    const { width, maxWidth, aspectRatio } = styleOf(screen.getByLabelText(ALT));
    expect({ width, maxWidth, aspectRatio }).toEqual({
      width: waiting.width,
      maxWidth: waiting.maxWidth,
      aspectRatio: waiting.aspectRatio,
    });
  });

  it('holds the place of the control under it too, offering it to nobody yet', async () => {
    let arrive: (_address: string) => void = () => {};
    mockImage.mockReturnValueOnce(new Promise((resolve) => (arrive = resolve)));
    const screen = await open();
    const frame = within(screen.getByTestId('chapter-picture'));

    expect(frame.getByText('Enlarge picture', { includeHiddenElements: true })).toBeTruthy();
    expect(frame.queryByText('Enlarge picture', { includeHiddenElements: false })).toBeNull();

    await act(async () => arrive(PICTURE));

    expect(frame.getAllByText('Enlarge picture', { includeHiddenElements: true })).toHaveLength(1);
    expect(frame.getByText('Enlarge picture', { includeHiddenElements: false })).toBeTruthy();
  });

  it('is held to what fits a laptop window in one look', async () => {
    windowSize.mockReturnValue(LAPTOP);
    const tall = { ...WAVE, width: 1000, height: 2000 };
    const screen = await open(undefined, { ...PAGE, images: [tall] });

    const { maxWidth, aspectRatio } = styleOf(await screen.findByLabelText(ALT));

    expect(Number(maxWidth) / Number(aspectRatio)).toBeCloseTo(
      LAPTOP.height * PAGE_HEIGHT_FRACTION,
    );
  });

  it('is never drawn wider than its own pixels', async () => {
    const small = { ...WAVE, width: 120, height: 60 };
    const screen = await open(undefined, { ...PAGE, images: [small] });

    expect(styleOf(await screen.findByLabelText(ALT)).maxWidth).toBe(small.width);
  });

  it('has a plain name when the course gives it no words', async () => {
    const page = { ...PAGE, body_markdown: '![](assets/wave.png)\n\nAfter.\n' };
    const screen = await open(undefined, page);

    expect(await screen.findByLabelText('Chapter picture')).toBeTruthy();
  });

  it('says so when it cannot load, and tries again when asked', async () => {
    mockImage.mockRejectedValueOnce(new Error('offline'));
    const screen = await open();
    const retry = await screen.findByTestId('chapter-picture-retry');
    expect(screen.getByText('This picture couldn’t load right now.')).toBeTruthy();

    fireEvent.press(retry);

    expect(await screen.findByLabelText(ALT)).toBeTruthy();
    expect(mockImage).toHaveBeenCalledTimes(2);
  });

  it('leaves the page alone when the server lists no such picture', async () => {
    const screen = await open(undefined, { ...PAGE, images: undefined });

    expect(screen.queryByTestId('chapter-picture')).toBeNull();
    expect(mockImage).not.toHaveBeenCalled();
  });
});

describe('enlarging a course picture', () => {
  it.each(['chapter-picture-enlarge', 'chapter-picture-press'])(
    'opens from %s and closes again',
    async (control) => {
      const screen = await open();
      fireEvent.press(await screen.findByTestId(control));

      const viewer = within(screen.getByTestId('chapter-picture-viewer'));
      expect(viewer.getByTestId('chapter-picture-enlarged').props.accessibilityLabel).toBe(ALT);

      fireEvent.press(viewer.getByTestId('chapter-picture-close'));
      expect(screen.queryByTestId('chapter-picture-viewer')).toBeNull();
    },
  );

  it('offers the keyboard and a screen reader one control, not two', async () => {
    const screen = await open();

    expect((await screen.findByTestId('chapter-picture-press')).props.accessible).toBe(false);
    expect(screen.getByRole('button', { name: 'Enlarge picture' })).toBeTruthy();
  });

  it.each([
    ['a phone', PHONE, ENLARGED_MIN_WIDTH],
    ['a laptop', LAPTOP, LAPTOP.width],
  ])('draws it at a readable width on %s', async (_name, size, expected) => {
    windowSize.mockReturnValue(size);
    const screen = await open();
    fireEvent.press(await screen.findByTestId('chapter-picture-enlarge'));

    const enlarged = styleOf(screen.getByTestId('chapter-picture-enlarged'));

    expect(enlarged).toMatchObject({
      width: expected,
      aspectRatio: WAVE.width / WAVE.height,
      backgroundColor: surface.raised,
    });
  });
});
