/* eslint-env jest */
/**
 * Settings › Choose your depths › Return mode (#3950). The switch is the
 * Return's own state: on means an arc is running. Turning it on opens the
 * Return's confirm and begins only on accept; turning it off opens the leave
 * confirm and leaves only on accept. Cancelling either changes nothing.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';

import type { ReturnArc, ReturnWeek } from '@/api';
import { RETURN_START_ERROR } from '@/features/Return/returnCopy';
import {
  RETURN_MODE_CLOSED_CAPTION,
  RETURN_MODE_LABEL,
  RETURN_MODE_OPEN_CAPTION,
} from '@/features/Return/returnModeCopy';
import type { ReturnMode } from '@/features/Return/useReturnMode';
import ReturnModeRow from '@/features/Settings/ReturnModeRow';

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
const mockAskToLeave = jest.fn();
const mockCancel = jest.fn();
const mockConfirmBegin = jest.fn<() => Promise<void>>(() => Promise.resolve());
const mockConfirmLeave = jest.fn<() => Promise<void>>(() => Promise.resolve());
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
    askToLeave: mockAskToLeave,
    cancel: mockCancel,
    confirmBegin: mockConfirmBegin,
    confirmLeave: mockConfirmLeave,
    ...mockMode,
  }),
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockMode = {};
});

describe('ReturnModeRow (#3950)', () => {
  it('is off, labelled, and says what the Return is while one can begin', () => {
    const { getByTestId, getByText } = render(<ReturnModeRow />);
    const toggle = getByTestId('return-mode-toggle');
    expect(toggle.props.value).toBe(false);
    expect(toggle.props.disabled).toBeFalsy();
    expect(toggle.props.accessibilityLabel).toBe(RETURN_MODE_LABEL);
    expect(getByText(RETURN_MODE_LABEL)).toBeTruthy();
    expect(getByTestId('return-mode-caption')).toHaveTextContent(RETURN_MODE_OPEN_CAPTION);
  });

  it('turning it on asks first, through the Return confirm', () => {
    const { getByTestId } = render(<ReturnModeRow />);
    fireEvent(getByTestId('return-mode-toggle'), 'valueChange', true);
    expect(mockAskToBegin).toHaveBeenCalledTimes(1);
    expect(mockConfirmBegin).not.toHaveBeenCalled();
  });

  it('the Return confirm begins on accept and cancels at no cost', () => {
    mockMode = { confirming: 'begin' };
    const { getByTestId } = render(<ReturnModeRow />);
    expect(getByTestId('contraction-return-week-1')).toHaveTextContent(
      '1. Coming home to steady ground',
    );
    fireEvent.press(getByTestId('contraction-return-confirm-cancel'));
    expect(mockCancel).toHaveBeenCalledTimes(1);
    expect(mockConfirmBegin).not.toHaveBeenCalled();
    fireEvent.press(getByTestId('contraction-return-confirm-accept'));
    expect(mockConfirmBegin).toHaveBeenCalledTimes(1);
  });

  it("is on while an arc runs, captioned with the arc's week", () => {
    mockMode = { arc: ARC, canBegin: false, weekLine: 'Week 1 · Coming home to steady ground' };
    const { getByTestId } = render(<ReturnModeRow />);
    expect(getByTestId('return-mode-toggle').props.value).toBe(true);
    expect(getByTestId('return-mode-caption')).toHaveTextContent(
      'Week 1 · Coming home to steady ground',
    );
  });

  it('turning it off asks first, and the leave confirm leaves only on accept', () => {
    mockMode = { arc: ARC, canBegin: false, weekLine: 'Week 1 · Coming home to steady ground' };
    const first = render(<ReturnModeRow />);
    fireEvent(first.getByTestId('return-mode-toggle'), 'valueChange', false);
    expect(mockAskToLeave).toHaveBeenCalledTimes(1);
    expect(mockConfirmLeave).not.toHaveBeenCalled();
    first.unmount();

    mockMode = { ...mockMode, confirming: 'leave' };
    const { getByTestId } = render(<ReturnModeRow />);
    expect(getByTestId('return-leave-confirm-place')).toHaveTextContent(
      'Week 1 · Coming home to steady ground',
    );
    fireEvent.press(getByTestId('return-leave-confirm-cancel'));
    expect(mockCancel).toHaveBeenCalledTimes(1);
    fireEvent.press(getByTestId('return-leave-confirm-accept'));
    expect(mockConfirmLeave).toHaveBeenCalledTimes(1);
  });

  it('is shut with a one-line reason while the Return is not open yet', () => {
    mockMode = { eligible: false, canBegin: false };
    const { getByTestId } = render(<ReturnModeRow />);
    const toggle = getByTestId('return-mode-toggle');
    expect(toggle.props.disabled).toBe(true);
    expect(toggle.props.accessibilityState).toEqual(
      expect.objectContaining({ disabled: true, checked: false }),
    );
    expect(getByTestId('return-mode-caption')).toHaveTextContent(RETURN_MODE_CLOSED_CAPTION);
  });

  it('holds still while a move is on its way', () => {
    mockMode = { pending: true };
    const { getByTestId } = render(<ReturnModeRow />);
    expect(getByTestId('return-mode-toggle').props.disabled).toBe(true);
  });

  it("says plainly when a move didn't go through", () => {
    mockMode = { error: RETURN_START_ERROR };
    const { getByTestId } = render(<ReturnModeRow />);
    expect(getByTestId('return-mode-error')).toHaveTextContent(RETURN_START_ERROR);
  });

  it('is absent while the habits ring is declined', () => {
    mockMode = { shown: false };
    const { queryByTestId } = render(<ReturnModeRow />);
    expect(queryByTestId('return-mode-row')).toBeNull();
  });
});
