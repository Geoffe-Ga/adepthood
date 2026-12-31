/* eslint-env jest */
// #3661: on the web a reader highlights a sentence of a letter where they are
// reading it, and the Promote pill comes to it -- no selection mode first. The
// promote it makes is the one "Promote a quote" makes: the same first-time
// note, the same route, the same notice and the same way back from a failure.
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, within } from '@testing-library/react-native';
import React from 'react';

import { FLOATING_PROMOTE_TEST_ID } from '../FloatingPromoteButton';
import LetterPassage from '../LetterPassage';
import { PROMOTED_NOTICE_COPY } from '../promoteExplainerCopy';

import { selectRendered } from './renderedSelectionTestKit';

import type { PromotedQuote } from '@/api';
import { ApiError } from '@/api';

const Platform = require('react-native').Platform as { OS: string };

type SpanCreate = (
  _marginaliaId: number,
  _span: { anchor_start: number; anchor_end: number },
) => Promise<PromotedQuote>;
const mockCreateForLetter = jest.fn() as jest.MockedFunction<SpanCreate>;
const mockSaveDismissed = jest.fn(() => Promise.resolve());
let mockDismissed = true;

jest.mock('@/api', () => {
  const actual = jest.requireActual('@/api') as Record<string, unknown>;
  return {
    ...actual,
    promotions: {
      createForLetter: (...a: unknown[]) =>
        (mockCreateForLetter as unknown as (...x: unknown[]) => unknown)(...a),
    },
  };
});
jest.mock('@/storage/promoteExplainerStorage', () => ({
  loadPromoteExplainerDismissed: () => Promise.resolve(mockDismissed),
  savePromoteExplainerDismissed: () => mockSaveDismissed(),
}));
// The pill leaves at once, so no fade outlives a test.
jest.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => true }));
jest.mock('../useRenderedSelection', () => require('./renderedSelectionTestKit'));
jest.mock('../webSelectionListener', () => ({
  useWebSelectionListener: jest.fn(),
  useInitialFieldSelection: jest.fn(),
}));

const ESSAY = 'The heron waits in the shallows until the light changes.';
const HERON = { start: 4, end: 9 };
const HERON_ANCHOR = { anchor_start: 4, anchor_end: 9 };

type RenderResult = ReturnType<typeof render>;

async function renderLetter(): Promise<RenderResult> {
  const utils = render(<LetterPassage marginaliaId={9} essay={ESSAY} textTestID="essay-text" />);
  await act(async () => {
    await Promise.resolve();
  });
  return utils;
}

async function press(utils: RenderResult, testID: string): Promise<void> {
  await act(async () => {
    fireEvent.press(utils.getByTestId(testID));
  });
}

let originalOS: string;
beforeEach(() => {
  originalOS = Platform.OS;
  Platform.OS = 'web';
  mockDismissed = true;
  mockCreateForLetter.mockReset();
  mockCreateForLetter.mockResolvedValue({ id: 32, ...HERON_ANCHOR } as PromotedQuote);
});
afterEach(() => {
  Platform.OS = originalOS;
});

describe('LetterPassage -- highlighting on the web', () => {
  it('raises the pill over the highlighted words, and withdraws it with them', async () => {
    const utils = await renderLetter();
    expect(utils.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();

    selectRendered(HERON);
    const pill = utils.getByTestId(FLOATING_PROMOTE_TEST_ID);
    within(pill).getByText('Promote');
    expect(pill.props.accessibilityLabel).toBe('Promote this passage');
    // Still reading: no selection field has opened.
    expect(utils.getByTestId('essay-text')).toHaveTextContent(ESSAY);
    expect(utils.queryByTestId('letter-quote-select-input')).toBeNull();

    selectRendered(null);
    expect(utils.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
  });

  it('promotes the words over the letter route, says so, and lets the highlight go', async () => {
    const utils = await renderLetter();
    selectRendered(HERON);
    await press(utils, FLOATING_PROMOTE_TEST_ID);

    expect(mockCreateForLetter).toHaveBeenCalledTimes(1);
    expect(mockCreateForLetter).toHaveBeenCalledWith(9, HERON_ANCHOR);
    expect(utils.getByTestId('quote-promotion-success')).toHaveTextContent(PROMOTED_NOTICE_COPY);
    expect(utils.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
  });

  it('lets the highlight go with the X, promoting nothing', async () => {
    const utils = await renderLetter();
    selectRendered(HERON);
    await press(utils, `${FLOATING_PROMOTE_TEST_ID}-cancel`);

    expect(mockCreateForLetter).not.toHaveBeenCalled();
    expect(utils.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
  });

  it('shows a first-time reader the note, then promotes the words they chose', async () => {
    mockDismissed = false;
    const utils = await renderLetter();
    selectRendered(HERON);
    await press(utils, FLOATING_PROMOTE_TEST_ID);

    expect(mockCreateForLetter).not.toHaveBeenCalled();
    const goAhead = utils.getByTestId('promote-explainer-continue');
    within(goAhead).getByText('Promote the passage');
    await press(utils, 'promote-explainer-continue');

    expect(mockCreateForLetter).toHaveBeenCalledWith(9, HERON_ANCHOR);
    expect(utils.getByTestId('essay-text')).toHaveTextContent(ESSAY);
  });

  it('asks once: a note ticked away here is not shown before selection mode either', async () => {
    mockDismissed = false;
    const utils = await renderLetter();
    selectRendered(HERON);
    await press(utils, FLOATING_PROMOTE_TEST_ID);
    await press(utils, 'promote-explainer-dont-show');
    await press(utils, 'promote-explainer-cancel');
    expect(mockCreateForLetter).not.toHaveBeenCalled();
    expect(mockSaveDismissed).toHaveBeenCalledTimes(1);

    await press(utils, 'letter-promote-open');
    expect(utils.getByTestId('letter-quote-select-input').props.value).toBe(ESSAY);
  });

  it('stands the pill where the link and the notice were, and gives the place back', async () => {
    const utils = await renderLetter();
    selectRendered(HERON);
    await press(utils, FLOATING_PROMOTE_TEST_ID);
    selectRendered({ start: 0, end: 3 });

    expect(utils.queryByTestId('letter-promote-open')).toBeNull();
    expect(utils.queryByTestId('letter-promotion-feedback')).toBeNull();
    // Unseen, but its room kept: the letter does not move under the pointer.
    utils.getByTestId('letter-promote-open', { includeHiddenElements: true });

    selectRendered(null);
    utils.getByTestId('letter-promote-open');
    utils.getByTestId('quote-promotion-success');
  });

  it('keeps selection mode, whose note still asks for a passage, and never shows two pills', async () => {
    mockDismissed = false;
    const utils = await renderLetter();
    selectRendered(HERON);
    selectRendered(null);
    await press(utils, 'letter-promote-open');
    within(utils.getByTestId('promote-explainer-continue')).getByText('Choose the passage');
    await press(utils, 'promote-explainer-continue');

    expect(mockCreateForLetter).not.toHaveBeenCalled();
    expect(utils.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
    fireEvent(utils.getByTestId('letter-quote-select-input'), 'selectionChange', {
      nativeEvent: { selection: HERON },
    });
    expect(utils.getAllByTestId(FLOATING_PROMOTE_TEST_ID)).toHaveLength(1);
  });

  it('says why an Intimate page keeps its letter, and offers the same words again', async () => {
    mockCreateForLetter.mockRejectedValueOnce(new ApiError(409, 'quote_source_restricted'));
    const utils = await renderLetter();
    selectRendered(HERON);
    await press(utils, FLOATING_PROMOTE_TEST_ID);

    expect(utils.getByTestId('quote-promotion-error')).toHaveTextContent(
      /page this letter answered is marked Intimate/,
    );
    await press(utils, 'quote-promotion-retry');
    expect(mockCreateForLetter).toHaveBeenLastCalledWith(9, HERON_ANCHOR);
  });
});

describe('LetterPassage -- on a phone', () => {
  it('has no highlighting to answer: the letter is drawn as it always was', async () => {
    Platform.OS = 'ios';
    const utils = await renderLetter();
    selectRendered(HERON);

    expect(utils.queryByTestId(FLOATING_PROMOTE_TEST_ID)).toBeNull();
    expect(utils.getByTestId('essay-text').props.dataSet).toBeUndefined();
  });
});
