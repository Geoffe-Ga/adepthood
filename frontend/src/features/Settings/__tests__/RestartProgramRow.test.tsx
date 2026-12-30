/* eslint-env jest */
/**
 * Settings › Account › Restart the program (#3954): the row is offered to
 * everyone, and opens one confirm that names what restarts and what is kept.
 */
import { jest, describe, it, expect, beforeEach } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';

import {
  RESTART_DESCRIPTION,
  RESTART_ERROR,
  RESTART_GUARANTEE,
  RESTART_HEADING,
  RESTART_LABEL,
} from '@/features/Settings/restartProgramCopy';
import RestartProgramRow from '@/features/Settings/RestartProgramRow';
import type { RestartProgram } from '@/features/Settings/useRestartProgram';

const mockAsk = jest.fn();
const mockCancel = jest.fn();
const mockConfirm = jest.fn<() => Promise<void>>(() => Promise.resolve());
let mockState: Partial<RestartProgram> = {};
jest.mock('@/features/Settings/useRestartProgram', () => ({
  useRestartProgram: (): RestartProgram => ({
    open: false,
    pending: false,
    error: null,
    ask: mockAsk,
    cancel: mockCancel,
    confirm: mockConfirm,
    ...mockState,
  }),
}));

beforeEach(() => {
  jest.clearAllMocks();
  mockState = {};
});

describe('RestartProgramRow (#3954)', () => {
  it('names the Restart and what it keeps, and asks on press', () => {
    const { getByTestId, getByText, queryByTestId } = render(<RestartProgramRow />);
    expect(getByText(RESTART_LABEL)).toBeTruthy();
    expect(getByText(RESTART_DESCRIPTION)).toBeTruthy();
    expect(queryByTestId('restart-program-confirm-card')).toBeNull();
    fireEvent.press(getByTestId('settings-row-restart'));
    expect(mockAsk).toHaveBeenCalledTimes(1);
  });

  it('the open confirm says what is kept and restarts only on accept', () => {
    mockState = { open: true };
    const { getByTestId, getByText } = render(<RestartProgramRow />);
    expect(getByText(RESTART_HEADING)).toBeTruthy();
    expect(getByText(RESTART_GUARANTEE)).toBeTruthy();
    fireEvent.press(getByTestId('restart-program-confirm-cancel'));
    expect(mockCancel).toHaveBeenCalledTimes(1);
    expect(mockConfirm).not.toHaveBeenCalled();
    fireEvent.press(getByTestId('restart-program-confirm-accept'));
    expect(mockConfirm).toHaveBeenCalledTimes(1);
  });

  it('holds the confirm while a restart is on its way', () => {
    mockState = { open: true, pending: true };
    const { getByTestId } = render(<RestartProgramRow />);
    expect(getByTestId('restart-program-confirm-accept').props.accessibilityState).toEqual({
      disabled: true,
    });
  });

  it('shows a refused restart on the confirm', () => {
    mockState = { open: true, error: RESTART_ERROR };
    const { getByTestId } = render(<RestartProgramRow />);
    expect(getByTestId('restart-program-confirm-error').props.children).toBe(RESTART_ERROR);
  });
});
