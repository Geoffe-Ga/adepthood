/* eslint-env jest */
// #3661: on the web a reader highlights words of the rendered chapter and the
// same pill comes to them -- Promote beside Write a note -- with "Select a
// passage" still there as the keyboard's way in.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, within } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

import type * as Api from '../../../api';
import { selectRendered } from '../../Journal/__tests__/renderedSelectionTestKit';
import { FLOATING_PROMOTE_TEST_ID } from '../../Journal/FloatingPromoteButton';
import { PROMOTED_NOTICE_COPY } from '../../Journal/promoteExplainerCopy';
import ChapterReader from '../ChapterReader';

const Platform = require('react-native').Platform as { OS: string };

type SpanCreate = (
  _contentId: number,
  _span: { anchor_start: number; anchor_end: number },
) => Promise<Api.PromotedQuote>;
const mockCreateForCourse = jest.fn() as jest.MockedFunction<SpanCreate>;
const mockContentBody = jest.fn<() => Promise<Api.ContentBody>>();
let mockDismissed = true;

jest.mock('../../../api', () => ({
  ApiError: (jest.requireActual('../../../api') as Record<string, unknown>).ApiError,
  course: {
    contentBody: () => mockContentBody(),
    stageIntroBody: () => mockContentBody(),
  },
  promotions: {
    createForCourse: (...a: unknown[]) =>
      (mockCreateForCourse as unknown as (...x: unknown[]) => unknown)(...a),
  },
}));
jest.mock('@/storage/promoteExplainerStorage', () => ({
  loadPromoteExplainerDismissed: () => Promise.resolve(mockDismissed),
  savePromoteExplainerDismissed: () => Promise.resolve(),
}));
// The pill leaves at once, so no fade outlives a test.
jest.mock('@/hooks/useReducedMotion', () => ({
  useReducedMotion: () => true,
  useReducedMotionSetting: () => true,
}));
jest.mock('../../Journal/useRenderedSelection', () =>
  require('../../Journal/__tests__/renderedSelectionTestKit'),
);

// ``# Chapter One\n\n`` is 15 code points, so {7, 11} as shown is {22, 26} as served.
const CHAPTER = {
  title: 'Chapter One',
  content_type: 'chapter',
  body_markdown: '# Chapter One\n\n\u{1F3B8} solo riff selected here.\n',
};
const RIFF = { start: 7, end: 11 };
const SERVED_RIFF = { anchor_start: 22, anchor_end: 26 };
const NOTE_TEST_ID = `${FLOATING_PROMOTE_TEST_ID}-secondary`;

type Screen = ReturnType<typeof render>;

async function openChapter(
  over: Partial<React.ComponentProps<typeof ChapterReader>> = {},
): Promise<Screen> {
  const screen = render(
    <ChapterReader
      source={{ kind: 'content', id: 4 }}
      fallbackTitle="x"
      onBack={jest.fn()}
      onWriteNote={jest.fn()}
      {...over}
    />,
  );
  await screen.findByTestId('reader-markdown');
  // Let the first-time note's stored flag settle before the pill is pressed.
  await act(async () => {
    await Promise.resolve();
  });
  return screen;
}

async function press(screen: Screen, testID: string): Promise<void> {
  await act(async () => {
    fireEvent.press(screen.getByTestId(testID));
  });
}

const originalOS = Platform.OS;
beforeEach(() => {
  jest.clearAllMocks();
  Platform.OS = 'web';
  mockDismissed = true;
  mockContentBody.mockResolvedValue(CHAPTER);
  mockCreateForCourse.mockResolvedValue({
    ...SERVED_RIFF,
    id: 31,
    source_kind: 'course',
    source_entry_id: null,
    source_content_id: 4,
    source_marginalia_id: null,
    anchor_text: 'riff',
    pending: true,
    stale: false,
  });
});
afterEach(() => {
  Platform.OS = originalOS;
});

describe('highlighting words of a chapter', () => {
  it('raises the pill over the chapter, and lets it go with the highlight', async () => {
    const screen = await openChapter();
    expect(screen.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();

    selectRendered(RIFF);
    within(screen.getByTestId(FLOATING_PROMOTE_TEST_ID)).getByText('Promote');
    within(screen.getByTestId(NOTE_TEST_ID)).getByText('Write a note');
    expect(screen.getByTestId('reader-write-note-affordance')).toBeTruthy();
    expect(screen.getByTestId('reader-markdown')).toBeTruthy();

    selectRendered(null);
    expect(screen.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
  });

  it('promotes the words at their place in the chapter as served, and says so', async () => {
    const screen = await openChapter();
    selectRendered(RIFF);
    await press(screen, FLOATING_PROMOTE_TEST_ID);

    expect(mockCreateForCourse).toHaveBeenCalledTimes(1);
    expect(mockCreateForCourse).toHaveBeenCalledWith(4, SERVED_RIFF);
    expect(await screen.findByText(PROMOTED_NOTICE_COPY)).toBeTruthy();
    expect(screen.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
  });

  it('keeps the pressed words for the first-time note', async () => {
    mockDismissed = false;
    const screen = await openChapter();
    selectRendered(RIFF);
    await press(screen, FLOATING_PROMOTE_TEST_ID);
    expect(mockCreateForCourse).not.toHaveBeenCalled();

    await press(screen, 'promote-explainer-continue');
    expect(mockCreateForCourse).toHaveBeenCalledWith(4, SERVED_RIFF);
  });

  it('hands the words to a note once the reader says so, and to none if they stay', async () => {
    const onWriteNote = jest.fn();
    const screen = await openChapter({ onWriteNote });
    act(() => {
      fireEvent.scroll(screen.getByTestId('reader-markdown'), {
        nativeEvent: { contentOffset: { x: 0, y: 240 } },
      });
    });
    selectRendered(RIFF);
    await press(screen, NOTE_TEST_ID);
    await press(screen, 'write-note-dialog-cancel');
    expect(onWriteNote).not.toHaveBeenCalled();

    selectRendered(RIFF);
    await press(screen, NOTE_TEST_ID);
    await press(screen, 'write-note-dialog-confirm');
    expect(onWriteNote).toHaveBeenCalledTimes(1);
    expect(onWriteNote).toHaveBeenCalledWith({
      text: 'riff',
      sourceTitle: 'Chapter One',
      scrollOffset: 240,
    });
  });

  it('moves the chapter controls out of the pill’s way and back', async () => {
    const screen = await openChapter({
      renderFooter: (revealed) => <Text>{revealed ? 'controls' : 'no controls'}</Text>,
    });
    const reader = screen.getByTestId('reader-markdown');
    act(() => {
      fireEvent(reader, 'layout', { nativeEvent: { layout: { height: 600 } } });
      fireEvent(reader, 'contentSizeChange', 390, 500);
    });
    expect(screen.getByText('controls')).toBeTruthy();
    selectRendered(RIFF);
    expect(screen.getByText('no controls')).toBeTruthy();
    selectRendered(null);
    expect(screen.getByText('controls')).toBeTruthy();
  });

  it('never stands beside the selection field’s own pill', async () => {
    const screen = await openChapter();
    selectRendered(RIFF);
    await press(screen, 'reader-write-note-affordance');
    expect(screen.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
    expect(screen.getByTestId('passage-select-input')).toBeTruthy();
  });

  it.each([
    ['an introduction', { source: { kind: 'intro', stageNumber: 1 } as const }],
    ['a reader with nowhere to write', { onWriteNote: undefined }],
  ])('offers nothing on %s', async (_what, over) => {
    const screen = await openChapter(over);
    selectRendered(RIFF);
    expect(screen.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
  });

  it('is not there on a phone app, where words cannot be highlighted', async () => {
    Platform.OS = 'ios';
    const screen = await openChapter();
    selectRendered(RIFF);
    expect(screen.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
  });
});
