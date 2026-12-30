/* eslint-env jest */
/**
 * The Map's Return entry (#3950): a way to step into the Return on purpose
 * while one can begin, and the running arc's week and focus while one runs.
 * It is a row of the Map's side drawer, under Stats and progress, with its
 * own icon and a one-line caption.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';
import { Dimensions, StyleSheet } from 'react-native';

import MapReturnEntry from '../MapReturnEntry';

import type { ReturnArc, ReturnWeek } from '@/api';
import { type } from '@/design/tokens';
import { RETURN_START_ERROR } from '@/features/Return/returnCopy';
import {
  RETURN_MAP_BEGIN,
  RETURN_MAP_BEGIN_A11Y,
  RETURN_MAP_HEADING,
  RETURN_MAP_OPEN_BODY,
} from '@/features/Return/returnModeCopy';
import type { ReturnMode } from '@/features/Return/useReturnMode';

const WEEKS: ReturnWeek[] = [
  { week_number: 1, focus: 'self', title: 'Coming home to steady ground', framing: 'f1' },
];
const ARC: ReturnArc = {
  started_at: '2026-12-01T00:00:00Z',
  paused: false,
  week: 1,
  focus: 'self',
  complete: false,
  last_sat_on: null,
};

const mockAskToBegin = jest.fn();
const mockCancel = jest.fn();
const mockConfirmBegin = jest.fn<() => Promise<void>>(() => Promise.resolve());
let mockMode: Partial<ReturnMode> = {};

jest.mock('@/features/Return/useReturnMode', () => ({
  useReturnMode: (): ReturnMode => ({
    shown: true,
    eligible: true,
    arc: null,
    weeks: WEEKS,
    canBegin: true,
    weekLine: null,
    confirming: null,
    pending: false,
    error: null,
    askToBegin: mockAskToBegin,
    askToLeave: jest.fn(),
    cancel: mockCancel,
    confirmBegin: mockConfirmBegin,
    confirmLeave: jest.fn<() => Promise<void>>(),
    ...mockMode,
  }),
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockMode = {};
});

describe('MapReturnEntry (#3950) — a row of the Map drawer', () => {
  it('offers a Return that can begin, with an icon and a caption, and asks before anything starts', () => {
    const { getByTestId, getByRole, getByText } = render(<MapReturnEntry />);
    expect(getByTestId('map-return-icon')).toBeTruthy();
    expect(getByText(RETURN_MAP_OPEN_BODY)).toBeTruthy();
    const begin = getByRole('button', { name: RETURN_MAP_BEGIN_A11Y });
    expect(getByTestId('map-return-begin')).toHaveTextContent(RETURN_MAP_BEGIN);
    fireEvent.press(begin);
    expect(mockAskToBegin).toHaveBeenCalledTimes(1);
    expect(mockConfirmBegin).not.toHaveBeenCalled();
  });

  it('begins through the Return confirm, and cancelling it changes nothing', () => {
    mockMode = { confirming: 'begin' };
    const { getByTestId } = render(<MapReturnEntry />);
    fireEvent.press(getByTestId('contraction-return-confirm-cancel'));
    expect(mockCancel).toHaveBeenCalledTimes(1);
    expect(mockConfirmBegin).not.toHaveBeenCalled();
    fireEvent.press(getByTestId('contraction-return-confirm-accept'));
    expect(mockConfirmBegin).toHaveBeenCalledTimes(1);
  });

  it("names the running arc's week under the Return's own heading, with nothing to begin", () => {
    mockMode = { arc: ARC, canBegin: false, weekLine: 'Week 1 · Coming home to steady ground' };
    const { getByTestId, getByText, queryByTestId } = render(<MapReturnEntry />);
    expect(getByTestId('map-return-icon')).toBeTruthy();
    expect(getByText(RETURN_MAP_HEADING)).toBeTruthy();
    expect(getByTestId('map-return-week')).toHaveTextContent(
      'Week 1 · Coming home to steady ground',
    );
    expect(queryByTestId('map-return-begin')).toBeNull();
  });

  it("says plainly when a begin didn't go through", () => {
    mockMode = { error: RETURN_START_ERROR };
    const { getByTestId } = render(<MapReturnEntry />);
    expect(getByTestId('map-return-error')).toHaveTextContent(RETURN_START_ERROR);
  });

  it("sets the failure line in the row's caption type and speaks it politely (#3968)", () => {
    mockMode = { error: RETURN_START_ERROR };
    const { getByTestId, getByText } = render(<MapReturnEntry />);
    const error = getByTestId('map-return-error');
    const { caption } = type(Dimensions.get('window').width);
    expect(StyleSheet.flatten(error.props.style)).toMatchObject(caption);
    expect(error.props.accessibilityLiveRegion).toBe('polite');
    // The row's standing description is not news, so it is not announced.
    expect(getByText(RETURN_MAP_OPEN_BODY).props.accessibilityLiveRegion).toBeUndefined();
  });

  it('is absent while the Return is not open, or the habits ring is declined', () => {
    mockMode = { eligible: false, canBegin: false };
    expect(render(<MapReturnEntry />).queryByTestId('map-return')).toBeNull();
    mockMode = { shown: false };
    expect(render(<MapReturnEntry />).queryByTestId('map-return')).toBeNull();
  });
});
