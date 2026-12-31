/* eslint-env jest */
/**
 * "Sign in with Workshop" (ADR 0016): offered on the log-in screen where the
 * server says so, and one press that comes back signed in or says why not.
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import React from 'react';

import { ApiError, type WorkshopSignIn, type WorkshopSignInOffer } from '@/api';
import { USER_FACING_ERROR_MESSAGES } from '@/api/errorMessages';
import LoginScreen from '@/features/Auth/LoginScreen';
import { ReauthSheet } from '@/features/Auth/ReauthSheet';
import SignupScreen from '@/features/Auth/SignupScreen';
import { WORKSHOP_SIGN_IN_FAILED } from '@/features/Auth/useWorkshopSignIn';

type PromptResult = { type: string; params?: Record<string, string>; error?: { code: string } };

const OFFER: WorkshopSignInOffer = {
  authorization_endpoint: 'https://workshop.example/oauth/authorize',
  client_id: 'client-1',
};
const REQUEST = {
  codeVerifier: 'the-secret-for-this-attempt',
  redirectUri: 'https://app.example/workshop-link',
};
const FINISHED: PromptResult = { type: 'success', params: { code: 'one-time' } };

const mockOffer = jest.fn<() => Promise<{ sign_in: WorkshopSignInOffer | null }>>();
jest.mock('@/api', () => {
  const actual = jest.requireActual<{ auth: object }>('@/api');
  return { ...actual, auth: { ...actual.auth, workshopOffer: () => mockOffer() } };
});

const mockLogin = jest.fn<(_signIn: WorkshopSignIn) => Promise<void>>();
jest.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ loginWithWorkshop: mockLogin, login: jest.fn(), dismissReauth: jest.fn() }),
}));

const mockPrompt = jest.fn<() => Promise<PromptResult>>();
let mockRequest: typeof REQUEST | null = REQUEST;
const mockUseAuthRequest = jest.fn((_config: unknown, _discovery: unknown) => [
  mockRequest,
  null,
  mockPrompt,
]);
jest.mock('expo-auth-session', () => ({
  makeRedirectUri: ({ path }: { path: string }) => `https://app.example/${path}`,
  useAuthRequest: (config: unknown, discovery: unknown) => mockUseAuthRequest(config, discovery),
}));

const BUTTON = 'workshop-sign-in';
const ERROR = 'workshop-sign-in-error';
const navigation = { navigate: jest.fn() };

beforeEach(() => {
  jest.clearAllMocks();
  mockRequest = REQUEST;
  mockOffer.mockResolvedValue({ sign_in: OFFER });
  mockLogin.mockResolvedValue(undefined);
  mockPrompt.mockResolvedValue(FINISHED);
});

/** The log-in screen, once the server has offered the Workshop. */
async function offered() {
  render(<LoginScreen navigation={navigation} />);
  return screen.findByTestId(BUTTON);
}

async function press(): Promise<void> {
  await act(async () => {
    fireEvent.press(screen.getByTestId(BUTTON));
  });
}

describe('where it is offered', () => {
  it('is on the log-in screen, by name', async () => {
    await offered();
    expect(screen.getByRole('button', { name: 'Sign in with Workshop' })).toBeTruthy();
  });

  it('is on the sheet that asks somebody to sign back in', async () => {
    render(<ReauthSheet />);
    await screen.findByTestId(BUTTON);
    await press();
    expect(mockLogin).toHaveBeenCalledTimes(1);
  });

  it('is not where a new account is made: it makes none', async () => {
    render(<SignupScreen navigation={navigation} />);
    await act(async () => undefined);
    expect(screen.queryByTestId(BUTTON)).toBeNull();
    expect(mockOffer).not.toHaveBeenCalled();
  });

  it.each([
    ['the server has none to offer', () => mockOffer.mockResolvedValue({ sign_in: null })],
    ['the server does not answer', () => mockOffer.mockRejectedValue(new Error('offline'))],
  ])('is absent when %s, and email is still there', async (_why, arrange) => {
    arrange();
    render(<LoginScreen navigation={navigation} />);
    await act(async () => undefined);
    expect(screen.queryByTestId(BUTTON)).toBeNull();
    expect(screen.queryByTestId(ERROR)).toBeNull();
    expect(screen.getByTestId('login-submit')).toBeTruthy();
  });
});

describe('signing in', () => {
  it("asks the Workshop's own page for no more than who the person is", async () => {
    await offered();
    expect(mockUseAuthRequest).toHaveBeenLastCalledWith(
      { clientId: 'client-1', redirectUri: REQUEST.redirectUri, scopes: ['openid'] },
      { authorizationEndpoint: OFFER.authorization_endpoint },
    );
  });

  it('hands the finished sign-in over, with the secret it began with', async () => {
    await offered();
    await press();
    expect(mockLogin.mock.calls).toEqual([
      [
        {
          code: 'one-time',
          code_verifier: REQUEST.codeVerifier,
          redirect_uri: REQUEST.redirectUri,
        },
      ],
    ]);
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });

  it('is busy while the Workshop is open, and a second press opens nothing', async () => {
    let finish: (_result: PromptResult) => void = () => undefined;
    mockPrompt.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    const button = await offered();
    await press();
    expect(button.props.accessibilityState).toEqual({ disabled: true, busy: true });
    await press();
    expect(mockPrompt).toHaveBeenCalledTimes(1);
    await act(async () => finish({ type: 'dismiss' }));
    expect(screen.getByTestId(BUTTON).props.accessibilityState).toEqual({
      disabled: false,
      busy: false,
    });
  });

  it.each([
    ['a closed window', { type: 'dismiss' }],
    ['Cancel on the Workshop page', { type: 'error', error: { code: 'access_denied' } }],
  ])('%s is a choice, not a failure', async (_what, result) => {
    mockPrompt.mockResolvedValue(result);
    await offered();
    await press();
    expect(mockLogin).not.toHaveBeenCalled();
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });

  it.each([
    ['an answer to another attempt', { type: 'error', error: { code: 'state_mismatch' } }],
    ['an answer with no code', { type: 'success', params: {} }],
  ])('%s signs nobody in and says so', async (_what, result) => {
    mockPrompt.mockResolvedValue(result);
    await offered();
    await press();
    expect(mockLogin).not.toHaveBeenCalled();
    expect(screen.getByTestId(ERROR).props.children).toBe(WORKSHOP_SIGN_IN_FAILED);
  });

  it('says when the page could not be opened at all', async () => {
    mockPrompt.mockRejectedValue(new Error(''));
    await offered();
    await press();
    expect(screen.getByTestId(ERROR).props.children).toBe(WORKSHOP_SIGN_IN_FAILED);
  });

  it('opens nothing before the secret for this attempt exists', async () => {
    mockRequest = null;
    await offered();
    await press();
    expect(mockPrompt).not.toHaveBeenCalled();
  });

  it('tells somebody who has not linked what to do, and clears it on the next try', async () => {
    mockLogin.mockRejectedValueOnce(new ApiError(409, 'workshop_sign_in_not_linked'));
    await offered();
    await press();
    expect(screen.getByTestId(ERROR).props.children).toBe(
      USER_FACING_ERROR_MESSAGES.workshop_sign_in_not_linked,
    );
    await press();
    await waitFor(() => expect(screen.queryByTestId(ERROR)).toBeNull());
  });

  it('does not replace whoever signed in while the Workshop was open', async () => {
    let finish: (_result: PromptResult) => void = () => undefined;
    mockPrompt.mockReturnValue(new Promise((resolve) => (finish = resolve)));
    await offered();
    await press();
    screen.unmount();
    await act(async () => finish(FINISHED));
    expect(mockLogin).not.toHaveBeenCalled();
  });
});
