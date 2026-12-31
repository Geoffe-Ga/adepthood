/* eslint-env jest */
/**
 * Settings › Session › Sign out everywhere: asks once, ends the sessions at the
 * server first, and only then signs this device out.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import { ApiError } from '@/api';
import type { CourseSession } from '@/features/Course/courseSession';
import {
  SIGN_OUT_EVERYWHERE_BODY,
  SIGN_OUT_EVERYWHERE_FAILED,
} from '@/features/Settings/signOutEverywhereCopy';
import SignOutEverywhereRow from '@/features/Settings/SignOutEverywhereRow';

const mockSignOutEverywhere = jest.fn<(_token?: string) => Promise<void>>();
const mockLogout = jest.fn<() => Promise<void>>();
let mockSession: Pick<CourseSession, 'token' | 'current'> | null = null;

jest.mock('@/api', () => ({
  ...(jest.requireActual('@/api') as Record<string, unknown>),
  auth: { signOutEverywhere: (token?: string) => mockSignOutEverywhere(token) },
}));
jest.mock('@/context/AuthContext', () => ({ useAuth: () => ({ logout: mockLogout }) }));
jest.mock('@/features/Course/courseSession', () => ({
  captureCourseSession: () => mockSession,
}));

const ROW = 'settings-row-sign-out-everywhere';
const CARD = 'sign-out-everywhere-confirm-card';
const ACCEPT = 'sign-out-everywhere-confirm-accept';
const ERROR = 'sign-out-everywhere-confirm-error';

beforeEach(() => {
  mockSession = { token: 'mine', current: () => true };
  mockSignOutEverywhere.mockResolvedValue(undefined);
  mockLogout.mockResolvedValue(undefined);
});

afterEach(() => {
  jest.resetAllMocks();
});

/** Render the row and open its question. */
function asked() {
  const view = render(<SignOutEverywhereRow />);
  expect(view.queryByTestId(CARD)).toBeNull();
  fireEvent.press(view.getByTestId(ROW));
  expect(view.getByText(SIGN_OUT_EVERYWHERE_BODY)).toBeTruthy();
  return view;
}

describe('SignOutEverywhereRow', () => {
  it('does nothing until the question is answered yes', () => {
    const view = asked();
    fireEvent.press(view.getByTestId('sign-out-everywhere-confirm-cancel'));
    expect(view.queryByTestId(CARD)).toBeNull();
    expect(mockSignOutEverywhere).not.toHaveBeenCalled();
    expect(mockLogout).not.toHaveBeenCalled();
  });

  it('ends the sessions at the server, then signs this device out', async () => {
    let finish = (): void => undefined;
    mockSignOutEverywhere.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    const view = asked();
    fireEvent.press(view.getByTestId(ACCEPT));
    fireEvent.press(view.getByTestId(ACCEPT));

    expect(mockSignOutEverywhere.mock.calls).toEqual([['mine']]);
    expect(view.getByTestId(ACCEPT).props.accessibilityState).toEqual({ disabled: true });
    expect(mockLogout).not.toHaveBeenCalled();

    await act(async () => finish());
    expect(mockLogout).toHaveBeenCalledTimes(1);
  });

  it('stays signed in, and says so, when the server did not do it', async () => {
    mockSignOutEverywhere.mockRejectedValueOnce(new ApiError(500, 'Request failed'));
    const view = asked();
    fireEvent.press(view.getByTestId(ACCEPT));

    await waitFor(() => expect(view.getByTestId(ERROR)).toBeTruthy());
    expect(mockLogout).not.toHaveBeenCalled();

    // Asking again starts clean, and the second try goes through.
    fireEvent.press(view.getByTestId(ACCEPT));
    await waitFor(() => expect(mockLogout).toHaveBeenCalledTimes(1));
  });

  it('gives its own words to a failure nobody named', async () => {
    mockSignOutEverywhere.mockRejectedValueOnce(new Error('')); // no cause to repeat
    const view = asked();
    fireEvent.press(view.getByTestId(ACCEPT));
    await waitFor(() =>
      expect(view.getByTestId(ERROR).props.children).toBe(SIGN_OUT_EVERYWHERE_FAILED),
    );
  });

  it('leaves alone whoever signed in here meanwhile', async () => {
    mockSession = { token: 'mine', current: () => false };
    const view = asked();
    await act(async () => {
      fireEvent.press(view.getByTestId(ACCEPT));
    });
    expect(mockSignOutEverywhere).toHaveBeenCalledTimes(1);
    expect(mockLogout).not.toHaveBeenCalled();
  });

  it('sends nothing when nobody is signed in', async () => {
    mockSession = null;
    const view = asked();
    await act(async () => {
      fireEvent.press(view.getByTestId(ACCEPT));
    });
    expect(mockSignOutEverywhere).not.toHaveBeenCalled();
  });
});
