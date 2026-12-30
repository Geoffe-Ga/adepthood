/* eslint-env jest */
/* global describe, it, expect, beforeEach, jest */
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

/**
 * BUG-NAV-001 follow-up — the ReauthSheet is the user-facing surface of the
 * ``'reauth-required'`` state. These tests pin down its form wiring, error
 * rendering, submit lifecycle, and the dismiss-during-submit race that
 * @claude[bot] flagged on #245.
 */
const mockLogin = jest.fn<Promise<void>, [string, string]>();
const mockDismissReauth = jest.fn<Promise<void>, []>();

jest.mock('@/context/AuthContext', () => ({
  useAuth: () => ({
    token: null,
    authStatus: 'reauth-required',
    login: mockLogin,
    signup: jest.fn(),
    logout: jest.fn(),
    onUnauthorized: jest.fn(),
    dismissReauth: mockDismissReauth,
  }),
}));

jest.mock('@/api/errorMessages', () => ({
  FIELD_VALIDATION_MESSAGE: "Some of what you entered doesn't look right.",
  formatApiError: (_err: unknown, { fallback }: { fallback: string }) =>
    (_err as { message?: string })?.message ?? fallback,
}));

import { dialogColumn } from '@/design/tokens';
import { ReauthSheet } from '@/features/Auth/ReauthSheet';

/** The width of every sign-in form (``FORM_MAX_WIDTH``), spelled out so a change to it is noticed. */
const SIGN_IN_CARD_WIDTH = 480;

beforeEach(() => {
  mockLogin.mockReset();
  mockDismissReauth.mockReset();
  mockLogin.mockResolvedValue(undefined);
  mockDismissReauth.mockResolvedValue(undefined);
});

describe('ReauthSheet', () => {
  it('renders email + password fields and both action buttons', () => {
    const { getByTestId } = render(<ReauthSheet />);
    expect(getByTestId('reauth-email')).toBeTruthy();
    expect(getByTestId('reauth-password')).toBeTruthy();
    expect(getByTestId('reauth-submit')).toBeTruthy();
    expect(getByTestId('reauth-dismiss')).toBeTruthy();
  });

  it('centres a card no wider than the sign-in form on a laptop', () => {
    const { getByTestId } = render(<ReauthSheet />);
    expect(StyleSheet.flatten(getByTestId('reauth-card').props.style)).toMatchObject({
      ...dialogColumn,
      maxWidth: SIGN_IN_CARD_WIDTH,
    });
  });

  it('says you got signed out in plain words, never "session" or "credentials"', () => {
    const { getByText, queryByText } = render(<ReauthSheet />);
    expect(
      getByText('You got signed out. Sign back in and you’ll pick up right where you left off.'),
    ).toBeTruthy();
    expect(queryByText(/session|credentials/i)).toBeNull();
  });

  it('calls login with the canonicalized (trimmed + lowercased) email', async () => {
    const { getByTestId } = render(<ReauthSheet />);
    fireEvent.changeText(getByTestId('reauth-email'), '  User@Example.COM  ');
    fireEvent.changeText(getByTestId('reauth-password'), 'secret'); // pragma: allowlist secret
    fireEvent.press(getByTestId('reauth-submit'));

    await waitFor(
      () => expect(mockLogin).toHaveBeenCalledWith('user@example.com', 'secret'), // pragma: allowlist secret
    );
  });

  it('displays the formatted error when login rejects', async () => {
    mockLogin.mockRejectedValueOnce(new Error('Invalid credentials'));
    const { getByTestId, findByText } = render(<ReauthSheet />);
    fireEvent.changeText(getByTestId('reauth-email'), 'a@b.co');
    fireEvent.changeText(getByTestId('reauth-password'), 'pw'); // pragma: allowlist secret
    fireEvent.press(getByTestId('reauth-submit'));

    expect(await findByText('Invalid credentials')).toBeTruthy();
  });

  it('marks the submit button busy and disabled while a login is in flight', () => {
    const resolveLoginRef: { current: (() => void) | null } = { current: null };
    mockLogin.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveLoginRef.current = () => resolve();
        }),
    );

    const { getByTestId } = render(<ReauthSheet />);
    fireEvent.changeText(getByTestId('reauth-email'), 'a@b.co');
    fireEvent.changeText(getByTestId('reauth-password'), 'pw'); // pragma: allowlist secret
    fireEvent.press(getByTestId('reauth-submit'));

    const submit = getByTestId('reauth-submit');
    expect(submit.props.accessibilityState?.busy).toBe(true);
    expect(submit.props.accessibilityState?.disabled).toBe(true);
    expect(submit.props.accessibilityLabel).toBe('Sign back in');

    resolveLoginRef.current?.();
  });

  it('calls dismissReauth when "Sign out instead" is pressed', () => {
    const { getByTestId } = render(<ReauthSheet />);
    fireEvent.press(getByTestId('reauth-dismiss'));
    expect(mockDismissReauth).toHaveBeenCalledTimes(1);
  });

  // BUG-NAV-001 review follow-up: if dismiss fires while a login is in flight,
  // the login completion races the dismiss and can silently log the user back
  // in after they chose to sign out. Both dismiss entry points guard on
  // submitting — the disabled button here and the Android-back/onRequestClose
  // path covered below.
  it('disables the dismiss button while a login is in flight', () => {
    const resolveLoginRef: { current: (() => void) | null } = { current: null };
    mockLogin.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveLoginRef.current = () => resolve();
        }),
    );

    const { getByTestId } = render(<ReauthSheet />);
    fireEvent.changeText(getByTestId('reauth-email'), 'a@b.co');
    fireEvent.changeText(getByTestId('reauth-password'), 'pw'); // pragma: allowlist secret
    fireEvent.press(getByTestId('reauth-submit'));

    const dismiss = getByTestId('reauth-dismiss');
    expect(dismiss.props.accessibilityState?.disabled).toBe(true);

    // Tapping the disabled dismiss must be a no-op so the mid-flight login
    // cannot be silently superseded by a logout.
    fireEvent.press(dismiss);
    expect(mockDismissReauth).not.toHaveBeenCalled();

    resolveLoginRef.current?.();
  });

  // Android hardware back fires the Modal's onRequestClose directly, bypassing
  // the disabled dismiss button. It must honour the same in-flight guard so the
  // login cannot be silently superseded by a mid-flight sign-out.
  it('ignores Android-back (onRequestClose) while a login is in flight', () => {
    const resolveLoginRef: { current: (() => void) | null } = { current: null };
    mockLogin.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          resolveLoginRef.current = () => resolve();
        }),
    );

    const { getByTestId } = render(<ReauthSheet />);
    fireEvent.changeText(getByTestId('reauth-email'), 'a@b.co');
    fireEvent.changeText(getByTestId('reauth-password'), 'pw'); // pragma: allowlist secret
    fireEvent.press(getByTestId('reauth-submit'));

    fireEvent(getByTestId('reauth-sheet'), 'requestClose');
    expect(mockDismissReauth).not.toHaveBeenCalled();

    resolveLoginRef.current?.();
  });

  it('honours Android-back (onRequestClose) once the login promise settles', async () => {
    mockLogin.mockRejectedValueOnce(new Error('nope'));
    const { getByTestId } = render(<ReauthSheet />);
    fireEvent.changeText(getByTestId('reauth-email'), 'a@b.co');
    fireEvent.changeText(getByTestId('reauth-password'), 'pw'); // pragma: allowlist secret
    fireEvent.press(getByTestId('reauth-submit'));

    await waitFor(() =>
      expect(getByTestId('reauth-dismiss').props.accessibilityState?.disabled).toBe(false),
    );

    fireEvent(getByTestId('reauth-sheet'), 'requestClose');
    expect(mockDismissReauth).toHaveBeenCalledTimes(1);
  });

  it('re-enables the dismiss button once the login promise settles', async () => {
    mockLogin.mockRejectedValueOnce(new Error('nope'));
    const { getByTestId } = render(<ReauthSheet />);
    fireEvent.changeText(getByTestId('reauth-email'), 'a@b.co');
    fireEvent.changeText(getByTestId('reauth-password'), 'pw'); // pragma: allowlist secret
    fireEvent.press(getByTestId('reauth-submit'));

    await waitFor(() =>
      expect(getByTestId('reauth-dismiss').props.accessibilityState?.disabled).toBe(false),
    );
  });
});

describe('ReauthSheet required fields', () => {
  const ERROR_ID = 'reauth-error';

  it('blocks a blank sign-back-in without calling login', async () => {
    const { getByTestId, findByTestId } = render(<ReauthSheet />);

    fireEvent.press(getByTestId('reauth-submit'));

    expect(mockLogin).not.toHaveBeenCalled();
    const banner = await findByTestId(ERROR_ID);
    expect(banner.props.accessibilityRole).toBe('alert');
    expect(banner).toHaveTextContent('Enter your email and password to continue.');
    expect(getByTestId('reauth-email').props.accessibilityHint).toBe('Required.');
  });

  it('blocks when only the password is missing', async () => {
    const { getByTestId, findByTestId } = render(<ReauthSheet />);

    fireEvent.changeText(getByTestId('reauth-email'), 'a@b.co');
    fireEvent.press(getByTestId('reauth-submit'));

    expect(mockLogin).not.toHaveBeenCalled();
    expect(await findByTestId(ERROR_ID)).toHaveTextContent('Enter your password to continue.');
  });

  it('blocks when only the email is missing', async () => {
    const { getByTestId, findByTestId } = render(<ReauthSheet />);

    fireEvent.changeText(getByTestId('reauth-password'), 'pw'); // pragma: allowlist secret
    fireEvent.press(getByTestId('reauth-submit'));

    expect(mockLogin).not.toHaveBeenCalled();
    expect(await findByTestId(ERROR_ID)).toHaveTextContent('Enter your email to continue.');
  });

  it('submits on Enter from the password field once both fields are filled', async () => {
    const { getByTestId } = render(<ReauthSheet />);

    fireEvent.changeText(getByTestId('reauth-email'), 'a@b.co');
    fireEvent.changeText(getByTestId('reauth-password'), 'pw'); // pragma: allowlist secret
    fireEvent(getByTestId('reauth-password'), 'submitEditing');

    await waitFor(() => expect(mockLogin).toHaveBeenCalledWith('a@b.co', 'pw')); // pragma: allowlist secret
  });
});

describe('ReauthSheet fallback copy', () => {
  it('never blames the connection for a failure it cannot classify', async () => {
    // This suite stubs formatApiError to hand back ``err.message ?? fallback``,
    // so a rejection with no message is the way to reach the fallback itself.
    mockLogin.mockRejectedValueOnce({});
    const { getByTestId, findByTestId, queryByText } = render(<ReauthSheet />);

    fireEvent.changeText(getByTestId('reauth-email'), 'a@b.co');
    fireEvent.changeText(getByTestId('reauth-password'), 'pw'); // pragma: allowlist secret
    fireEvent.press(getByTestId('reauth-submit'));

    expect(await findByTestId('reauth-error')).toHaveTextContent(
      "We couldn't sign you back in. Wait a moment, then try once more.",
    );
    expect(queryByText(/connection/i)).toBeNull();
  });
});
