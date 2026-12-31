/* eslint-env jest */
/* global describe, it, expect, beforeEach, afterEach, jest */
import { renderHook, act, waitFor } from '@testing-library/react-native';
import React from 'react';

import { AuthProvider, useAuth } from '../AuthContext';

// Mock the API client
jest.mock('@/api', () => {
  const { ApiError } = jest.requireActual('@/api');
  return {
    ApiError,
    auth: {
      login: jest.fn(),
      signup: jest.fn(),
      requestPasswordReset: jest.fn(),
      confirmPasswordReset: jest.fn(),
      cancelPasswordReset: jest.fn(),
      oauthGoogle: jest.fn(),
    },
    refreshSessionToken: jest.fn(),
    resetTokenRotations: jest.fn(),
    setTokenGetter: jest.fn(),
    setOnUnauthorized: jest.fn(),
    setOnTokenRefreshed: jest.fn(),
    resetLlmApiKey: jest.fn(),
  };
});

// Mock authStorage
jest.mock('@/storage/authStorage', () => ({
  saveToken: jest.fn(() => Promise.resolve()),
  loadToken: jest.fn(() => Promise.resolve(null)),
  clearToken: jest.fn(() => Promise.resolve()),
  markLogoutPending: jest.fn(() => Promise.resolve()),
  isLogoutPending: jest.fn(() => Promise.resolve(false)),
  clearLogoutPending: jest.fn(() => Promise.resolve()),
  saveUserTimezone: jest.fn(() => Promise.resolve()),
  loadUserTimezone: jest.fn(() => Promise.resolve(null)),
  clearUserTimezone: jest.fn(() => Promise.resolve()),
}));

// Mock token utilities
jest.mock('@/utils/token', () => ({
  decodeJwtPayload: jest.fn(() => null),
  isTokenExpired: jest.fn(() => false),
  shouldRefreshToken: jest.fn(() => false),
  // The deadline arithmetic is pure; keep the real one so the timer tests
  // below schedule against the same instant production does.
  refreshDeadlineMs: jest.requireActual<typeof tokenModule>('@/utils/token').refreshDeadlineMs,
  REFRESH_BUFFER_SECONDS: 300,
}));

import {
  ApiError,
  auth,
  refreshSessionToken,
  resetLlmApiKey,
  resetTokenRotations,
  setOnTokenRefreshed,
  setOnUnauthorized,
  setTokenGetter,
} from '@/api';
import {
  saveToken,
  loadToken,
  clearToken,
  markLogoutPending,
  isLogoutPending,
  clearLogoutPending,
  saveUserTimezone,
  loadUserTimezone,
  clearUserTimezone,
} from '@/storage/authStorage';
import * as declineOwnership from '@/storage/declineOwnership';
import { isUserTimezonePending } from '@/storage/userCalendar';
import { getActiveUser } from '@/storage/userScope';
import * as userScope from '@/storage/userScope';
import { isTokenExpired, shouldRefreshToken } from '@/utils/token';
import type * as tokenModule from '@/utils/token';

const mockAuth = auth as jest.Mocked<typeof auth>;
const mockRefreshSession = refreshSessionToken as jest.MockedFunction<typeof refreshSessionToken>;
const mockResetTokenRotations = resetTokenRotations as jest.MockedFunction<
  typeof resetTokenRotations
>;
const mockLoadToken = loadToken as jest.MockedFunction<typeof loadToken>;
const mockSaveToken = saveToken as jest.MockedFunction<typeof saveToken>;
const mockClearToken = clearToken as jest.MockedFunction<typeof clearToken>;
const mockMarkLogoutPending = markLogoutPending as jest.MockedFunction<typeof markLogoutPending>;
const mockIsLogoutPending = isLogoutPending as jest.MockedFunction<typeof isLogoutPending>;
const mockClearLogoutPending = clearLogoutPending as jest.MockedFunction<typeof clearLogoutPending>;
const mockSaveUserTimezone = saveUserTimezone as jest.MockedFunction<typeof saveUserTimezone>;
const mockLoadUserTimezone = loadUserTimezone as jest.MockedFunction<typeof loadUserTimezone>;
const mockClearUserTimezone = clearUserTimezone as jest.MockedFunction<typeof clearUserTimezone>;
const mockSetTokenGetter = setTokenGetter as jest.MockedFunction<typeof setTokenGetter>;
const mockSetOnTokenRefreshed = setOnTokenRefreshed as jest.MockedFunction<
  typeof setOnTokenRefreshed
>;
const mockSetOnUnauthorized = setOnUnauthorized as jest.MockedFunction<typeof setOnUnauthorized>;
const mockResetLlmApiKey = resetLlmApiKey as jest.MockedFunction<typeof resetLlmApiKey>;
const mockIsTokenExpired = isTokenExpired as jest.MockedFunction<typeof isTokenExpired>;
const mockShouldRefreshToken = shouldRefreshToken as jest.MockedFunction<typeof shouldRefreshToken>;

function wrapper({ children }: { children: React.ReactNode }) {
  return <AuthProvider>{children}</AuthProvider>;
}

beforeEach(() => {
  jest.clearAllMocks();
  jest.useFakeTimers();
  mockLoadToken.mockResolvedValue(null);
  mockIsTokenExpired.mockReturnValue(false);
  mockShouldRefreshToken.mockReturnValue(false);
  mockIsLogoutPending.mockResolvedValue(false);
  // A device that has signed in even once has the server's zone cached, which
  // is the ordinary resume: no backfill, and every assertion below that reads
  // ``'UTC'`` reads the zone this device was actually told. The tests that
  // exercise the backfill set this to ``null`` — a session stored before the
  // cache existed — explicitly.
  mockLoadUserTimezone.mockResolvedValue('UTC');
});

afterEach(() => {
  jest.useRealTimers();
});

describe('AuthContext', () => {
  describe('initial state', () => {
    it('starts in the loading state while checking stored token', () => {
      // Never resolve loadToken so we stay in loading state
      mockLoadToken.mockReturnValue(new Promise(() => {}));
      const { result } = renderHook(() => useAuth(), { wrapper });

      expect(result.current.authStatus).toBe('loading');
      expect(result.current.token).toBeNull();
    });

    it('finishes loading with no user when no stored token', async () => {
      mockLoadToken.mockResolvedValue(null);
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      expect(result.current.token).toBeNull();
    });

    it('restores token from secure storage on mount', async () => {
      mockLoadToken.mockResolvedValue('stored-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      expect(result.current.token).toBe('stored-jwt');
    });

    it('registers token getter with API client on mount', async () => {
      mockLoadToken.mockResolvedValue('stored-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      expect(mockSetTokenGetter).toHaveBeenCalled();
      // Call the registered getter to verify it returns the token
      const getter = mockSetTokenGetter.mock.calls[0]![0] as () => string | null;
      expect(getter()).toBe('stored-jwt');
    });
  });

  describe('login', () => {
    it('calls API login and stores token on success', async () => {
      mockAuth.login.mockResolvedValue({ token: 'new-jwt', user_id: 1 });
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      await act(async () => {
        await result.current.login('user@test.com', 'password123');
      });

      expect(mockAuth.login).toHaveBeenCalledWith({
        email: 'user@test.com',
        password: 'password123', // pragma: allowlist secret
      });
      expect(mockSaveToken).toHaveBeenCalledWith('new-jwt');
      expect(result.current.token).toBe('new-jwt');
    });

    it('propagates API errors on login failure', async () => {
      mockAuth.login.mockRejectedValue(new Error('Invalid credentials'));
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      await expect(
        act(async () => {
          await result.current.login('user@test.com', 'wrong');
        }),
      ).rejects.toThrow('Invalid credentials');

      expect(result.current.token).toBeNull();
      expect(mockSaveToken).not.toHaveBeenCalled();
    });
  });

  describe('signup', () => {
    const LICENSE_KEY = 'A1B2C3D4-E5F6A7B8-C9D0E1F2-A3B4C5D6'; // pragma: allowlist secret

    it('calls API signup and stores token on success', async () => {
      mockAuth.signup.mockResolvedValue({ token: 'signup-jwt', user_id: 2 });
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      await act(async () => {
        await result.current.signup('new@test.com', 'password123', LICENSE_KEY);
      });

      // Signup attaches the device's IANA zone so the new account is
      // created with the user's local calendar from day one.  In the
      // jest environment ``Intl.DateTimeFormat().resolvedOptions().
      // timeZone`` resolves to ``"UTC"`` so the helper deterministically
      // returns ``"UTC"``; anything else here would indicate a
      // regression in ``detectDeviceTimezone``.
      expect(mockAuth.signup).toHaveBeenCalledWith({
        email: 'new@test.com',
        password: 'password123', // pragma: allowlist secret
        license_key: LICENSE_KEY,
        timezone: 'UTC',
      });
      expect(mockSaveToken).toHaveBeenCalledWith('signup-jwt');
      expect(result.current.token).toBe('signup-jwt');
    });

    // Normalising is the form's job: the context must not trim or case-fold,
    // or a key the user actually holds could be mangled en route to Gumroad.
    it('forwards the license key verbatim', async () => {
      mockAuth.signup.mockResolvedValue({ token: 'signup-jwt', user_id: 2 });
      const rawKey = '  MiXeD-Case-Key-9  '; // pragma: allowlist secret
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      await act(async () => {
        await result.current.signup('new@test.com', 'password123', rawKey);
      });

      expect(mockAuth.signup.mock.calls[0]![0]!.license_key).toBe(rawKey);
    });

    // BUG-AUTH-002: must not persist the user_id=0 anti-enumeration token (see ``authResponseSchema`` in schemas.ts).
    it('rejects the anti-enumeration sentinel without persisting the token', async () => {
      mockAuth.signup.mockResolvedValue({ token: 'dummy-jwt', user_id: 0 });
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      await expect(
        act(async () => {
          await result.current.signup('taken@test.com', 'password123', LICENSE_KEY);
        }),
      ).rejects.toMatchObject({ status: 409, detail: 'email_in_use' });

      expect(mockSaveToken).not.toHaveBeenCalled();
      expect(result.current.token).toBeNull();
      expect(result.current.authStatus).toBe('anonymous');
    });

    // The signup screen routes ``invalid_license`` to an inline field error,
    // so the context must not swallow, wrap, or re-code the rejection.
    it('propagates a license rejection unchanged so the screen can route it', async () => {
      mockAuth.signup.mockRejectedValue(new ApiError(400, 'invalid_license'));
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      await expect(
        act(async () => {
          await result.current.signup('new@test.com', 'password123', LICENSE_KEY);
        }),
      ).rejects.toMatchObject({ name: 'ApiError', status: 400, detail: 'invalid_license' });

      expect(mockSaveToken).not.toHaveBeenCalled();
      expect(result.current.token).toBeNull();
      expect(result.current.authStatus).toBe('anonymous');
    });
  });

  describe('loginWithGoogle', () => {
    const ID_TOKEN = 'google-header.google-payload.google-signature';
    const LICENSE_KEY = 'A1B2C3D4-E5F6A7B8-C9D0E1F2-A3B4C5D6'; // pragma: allowlist secret

    async function readyAuth() {
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));
      return result;
    }

    it('returns a success result and authenticates the device on 200', async () => {
      mockAuth.oauthGoogle.mockResolvedValue({ token: 'google-jwt', user_id: 5 });
      const result = await readyAuth();

      let outcome;
      await act(async () => {
        outcome = await result.current.loginWithGoogle(ID_TOKEN);
      });

      expect(outcome).toEqual({ kind: 'success' });
      expect(mockSaveToken).toHaveBeenCalledWith('google-jwt');
      expect(result.current.token).toBe('google-jwt');
      expect(result.current.authStatus).toBe('authenticated');
    });

    it('attaches the device timezone and omits the license key when none is given', async () => {
      mockAuth.oauthGoogle.mockResolvedValue({ token: 'google-jwt', user_id: 5 });
      const result = await readyAuth();

      await act(async () => {
        await result.current.loginWithGoogle(ID_TOKEN);
      });

      // Jest pins TZ=UTC, so ``detectDeviceTimezone`` resolves deterministically.
      expect(mockAuth.oauthGoogle).toHaveBeenCalledWith({
        id_token: ID_TOKEN,
        timezone: 'UTC',
      });
    });

    it('forwards the license key verbatim when one is supplied', async () => {
      mockAuth.oauthGoogle.mockResolvedValue({ token: 'google-jwt', user_id: 5 });
      const result = await readyAuth();

      await act(async () => {
        await result.current.loginWithGoogle(ID_TOKEN, LICENSE_KEY);
      });

      expect(mockAuth.oauthGoogle).toHaveBeenCalledWith({
        id_token: ID_TOKEN,
        license_key: LICENSE_KEY,
        timezone: 'UTC',
      });
    });

    // The 409 must arrive as a value, not a throw: a caller's catch block
    // would flatten it into the generic error branch and lose the license step.
    it('returns needs_license on a 409 without mutating auth state', async () => {
      mockAuth.oauthGoogle.mockRejectedValue(new ApiError(409, 'needs_license'));
      const result = await readyAuth();

      let outcome;
      await act(async () => {
        outcome = await result.current.loginWithGoogle(ID_TOKEN);
      });

      expect(outcome).toEqual({ kind: 'needs_license' });
      expect(mockSaveToken).not.toHaveBeenCalled();
      expect(result.current.token).toBeNull();
      expect(result.current.authStatus).toBe('anonymous');
    });

    it('returns an error result carrying the original failure on a 500', async () => {
      const failure = new ApiError(500, 'internal_error');
      mockAuth.oauthGoogle.mockRejectedValue(failure);
      const result = await readyAuth();

      let outcome;
      await act(async () => {
        outcome = await result.current.loginWithGoogle(ID_TOKEN);
      });

      expect(outcome).toEqual({ kind: 'error', error: failure });
      expect(mockSaveToken).not.toHaveBeenCalled();
      expect(result.current.token).toBeNull();
      expect(result.current.authStatus).toBe('anonymous');
    });

    it('returns an error result rather than throwing on a network failure', async () => {
      mockAuth.oauthGoogle.mockRejectedValue(new TypeError('Network request failed'));
      const result = await readyAuth();

      let outcome;
      await act(async () => {
        outcome = await result.current.loginWithGoogle(ID_TOKEN);
      });

      expect(outcome).toMatchObject({ kind: 'error' });
      expect(result.current.authStatus).toBe('anonymous');
    });

    // A 409 whose detail is something else is NOT the license refusal — routing
    // it to the license step would put the user in an unresolvable loop.
    it('treats a 409 with a different detail as a plain error', async () => {
      mockAuth.oauthGoogle.mockRejectedValue(new ApiError(409, 'email_in_use'));
      const result = await readyAuth();

      let outcome;
      await act(async () => {
        outcome = await result.current.loginWithGoogle(ID_TOKEN);
      });

      expect(outcome).toMatchObject({ kind: 'error' });
    });

    it('treats a 401 invalid_oauth_token as a plain error, not a license refusal', async () => {
      mockAuth.oauthGoogle.mockRejectedValue(new ApiError(401, 'invalid_oauth_token'));
      const result = await readyAuth();

      let outcome;
      await act(async () => {
        outcome = await result.current.loginWithGoogle(ID_TOKEN);
      });

      expect(outcome).toMatchObject({ kind: 'error' });
      expect(result.current.authStatus).toBe('anonymous');
    });
  });

  describe('logout', () => {
    it('clears token from state and storage', async () => {
      mockLoadToken.mockResolvedValue('existing-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.token).toBe('existing-jwt'));

      await act(async () => {
        await result.current.logout();
      });

      expect(mockClearToken).toHaveBeenCalled();
      expect(result.current.token).toBeNull();
    });

    // BUG-FE-STATE-001 review follow-up: if ``clearToken`` rejects (SecureStore
    // unavailable, device locked, etc.) logout must still null the in-memory
    // token and transition to ``anonymous`` — otherwise a flaky SecureStore
    // leaves the app indefinitely authenticated with a user who asked to
    // sign out.
    it('still transitions to anonymous when clearToken rejects', async () => {
      mockLoadToken.mockResolvedValue('existing-jwt');
      mockClearToken.mockRejectedValueOnce(new Error('SecureStore unavailable'));
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.token).toBe('existing-jwt'));

      await act(async () => {
        await result.current.logout();
      });

      expect(result.current.token).toBeNull();
      expect(result.current.authStatus).toBe('anonymous');
      warnSpy.mockRestore();
    });

    it('still calls resetLlmApiKey when clearToken rejects (teardown resilience)', async () => {
      mockLoadToken.mockResolvedValue('existing-jwt');
      mockClearToken.mockRejectedValueOnce(new Error('SecureStore unavailable'));
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.token).toBe('existing-jwt'));

      await act(async () => {
        await result.current.logout();
      });

      expect(mockResetLlmApiKey).toHaveBeenCalledTimes(1);
      warnSpy.mockRestore();
    });
  });

  describe('onUnauthorized', () => {
    it('clears auth state when called (for 401 handling)', async () => {
      mockLoadToken.mockResolvedValue('existing-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.token).toBe('existing-jwt'));

      await act(async () => {
        result.current.onUnauthorized();
      });

      expect(mockClearToken).toHaveBeenCalled();
      expect(result.current.token).toBeNull();
    });

    // BUG-API-018: an anonymous request that hits a protected endpoint never
    // had a session, so the navigator should collapse straight to 'anonymous'
    // rather than showing the "session expired" re-auth sheet.
    it("collapses to 'anonymous' (not 'reauth-required') when reason is not_authenticated", async () => {
      mockLoadToken.mockResolvedValue('stored-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));

      const unauthorized = mockSetOnUnauthorized.mock.calls.at(-1)?.[0];
      expect(typeof unauthorized).toBe('function');

      await act(async () => {
        unauthorized?.('not_authenticated');
      });

      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));
      expect(result.current.token).toBeNull();
    });

    // Signing out everywhere cancels the token this device still had requests out
    // with. Their 401s arrive after the sign-out, about a session already over.
    it('stays signed out when a request sent before signing out is refused after it', async () => {
      mockLoadToken.mockResolvedValue('stored-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
      const unauthorized = mockSetOnUnauthorized.mock.calls.at(-1)?.[0];

      await act(async () => {
        await result.current.logout();
      });
      await act(async () => {
        unauthorized?.('session_expired');
      });

      expect(result.current.authStatus).toBe('anonymous');
    });

    // #3396: an anonymous 401 landing right behind the expiry, before the
    // provider re-renders, still finds the sheet open in committed state.
    it('keeps reauth-required when not_authenticated lands before the sheet renders', async () => {
      mockLoadToken.mockResolvedValue('stored-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));

      const unauthorized = mockSetOnUnauthorized.mock.calls.at(-1)?.[0];

      await act(async () => {
        unauthorized?.('session_expired');
        unauthorized?.('not_authenticated');
      });

      await waitFor(() => expect(result.current.authStatus).toBe('reauth-required'));
      expect(result.current.token).toBeNull();
    });

    it('still transitions to reauth-required when clearToken rejects', async () => {
      mockLoadToken.mockResolvedValue('existing-jwt');
      mockClearToken.mockRejectedValueOnce(new Error('SecureStore unavailable'));
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.token).toBe('existing-jwt'));

      await act(async () => {
        result.current.onUnauthorized();
      });

      await waitFor(() => expect(result.current.authStatus).toBe('reauth-required'));
      expect(result.current.token).toBeNull();
      warnSpy.mockRestore();
    });
  });

  // #3034: the HTTP client remembers which tokens it has rotated so a request
  // that carried one is retried with its successor. That memory belongs to
  // ONE session: every boundary forgets it, first, so a late request of the
  // previous session can never be forwarded to that session's token.
  describe('rotation memory is forgotten at every session boundary (#3034)', () => {
    async function signedIn() {
      mockLoadToken.mockResolvedValue('existing-jwt');
      const hook = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(hook.result.current.token).toBe('existing-jwt'));
      mockResetTokenRotations.mockClear();
      return hook;
    }

    it('a resumed session does not forget anything on its own', async () => {
      await signedIn();
      expect(mockResetTokenRotations).not.toHaveBeenCalled();
    });

    it('logout forgets before it clears the stored token', async () => {
      const { result } = await signedIn();
      await act(async () => {
        await result.current.logout();
      });

      expect(mockResetTokenRotations).toHaveBeenCalledTimes(1);
      expect(mockResetTokenRotations.mock.invocationCallOrder[0]).toBeLessThan(
        mockClearToken.mock.invocationCallOrder[0] ?? 0,
      );
    });

    it('dismissing the re-auth sheet forgets', async () => {
      const { result } = await signedIn();
      await act(async () => {
        await result.current.dismissReauth();
      });

      expect(mockResetTokenRotations).toHaveBeenCalledTimes(1);
    });

    it('the context onUnauthorized forgets before it clears the stored token', async () => {
      const { result } = await signedIn();
      await act(async () => {
        result.current.onUnauthorized();
      });

      expect(mockResetTokenRotations).toHaveBeenCalledTimes(1);
      expect(mockResetTokenRotations.mock.invocationCallOrder[0]).toBeLessThan(
        mockClearToken.mock.invocationCallOrder[0] ?? 0,
      );
    });

    it('the API-layer 401 sink forgets', async () => {
      await signedIn();
      const unauthorized = mockSetOnUnauthorized.mock.calls.at(-1)?.[0];
      await act(async () => {
        unauthorized?.('session_expired');
      });

      expect(mockResetTokenRotations).toHaveBeenCalledTimes(1);
    });

    it('a fresh sign-in forgets before it stores the new token', async () => {
      const { result } = await signedIn();
      mockAuth.login.mockResolvedValue({ token: 'new-jwt', user_id: 1 });
      await act(async () => {
        await result.current.login('user@test.com', 'password123'); // pragma: allowlist secret
      });

      expect(mockResetTokenRotations).toHaveBeenCalledTimes(1);
      expect(mockResetTokenRotations.mock.invocationCallOrder[0]).toBeLessThan(
        mockSaveToken.mock.invocationCallOrder.at(-1) ?? 0,
      );
    });
  });

  // BUG-NAV-001 / BUG-NAV-002: the navigator must discriminate between
  // "transient 401, ask to re-auth" and "user is anonymous" — otherwise
  // any 401 during a tab switch unmounts BottomTabs and boots the user
  // to Signup. The machine also guards against re-entering ``'loading'``
  // mid-session: once bootstrap settles we never rewind.
  describe('authStatus state machine (BUG-NAV-001 / BUG-NAV-002)', () => {
    it("starts in 'loading' before the stored-token read resolves", () => {
      mockLoadToken.mockReturnValue(new Promise(() => {}));
      const { result } = renderHook(() => useAuth(), { wrapper });
      expect(result.current.authStatus).toBe('loading');
    });

    it("resolves to 'anonymous' when no token is stored", async () => {
      mockLoadToken.mockResolvedValue(null);
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));
    });

    it("resolves to 'authenticated' when a valid token is stored", async () => {
      mockLoadToken.mockResolvedValue('valid-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
    });

    it("resolves to 'anonymous' when the stored token is expired", async () => {
      mockLoadToken.mockResolvedValue('expired-jwt');
      mockIsTokenExpired.mockReturnValue(true);
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));
    });

    it("transitions to 'authenticated' after successful login", async () => {
      mockAuth.login.mockResolvedValue({ token: 'new-jwt', user_id: 1 });
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));

      await act(async () => {
        await result.current.login('user@test.com', 'password123');
      });
      expect(result.current.authStatus).toBe('authenticated');
    });

    it("transitions to 'reauth-required' on onUnauthorized (NOT 'anonymous')", async () => {
      mockLoadToken.mockResolvedValue('stored-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));

      await act(async () => {
        result.current.onUnauthorized();
      });
      await waitFor(() => expect(result.current.authStatus).toBe('reauth-required'));
      // Explicitly not 'anonymous' — that would unmount RootStack.
      expect(result.current.authStatus).not.toBe('anonymous');
    });

    it("transitions to 'anonymous' on explicit logout", async () => {
      mockLoadToken.mockResolvedValue('stored-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));

      await act(async () => {
        await result.current.logout();
      });
      expect(result.current.authStatus).toBe('anonymous');
    });

    it("does not re-enter 'loading' after bootstrap completes", async () => {
      mockLoadToken.mockResolvedValue(null);
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));

      mockAuth.login.mockResolvedValue({ token: 'new-jwt', user_id: 1 });
      await act(async () => {
        await result.current.login('user@test.com', 'p'); // pragma: allowlist secret
      });
      expect(result.current.authStatus).toBe('authenticated');

      await act(async () => {
        result.current.onUnauthorized();
      });
      // Still not 'loading' — we never rewind the one-shot bootstrap flag.
      await waitFor(() => expect(result.current.authStatus).toBe('reauth-required'));
      expect(result.current.authStatus).not.toBe('loading');
    });

    it("dismissReauth transitions from 'reauth-required' to 'anonymous'", async () => {
      mockLoadToken.mockResolvedValue('stored-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));

      await act(async () => {
        result.current.onUnauthorized();
      });
      await waitFor(() => expect(result.current.authStatus).toBe('reauth-required'));

      await act(async () => {
        await result.current.dismissReauth();
      });
      expect(result.current.authStatus).toBe('anonymous');
    });
  });

  describe('token expiration on startup', () => {
    it('discards an expired stored token', async () => {
      mockLoadToken.mockResolvedValue('expired-jwt');
      mockIsTokenExpired.mockReturnValue(true);

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      expect(result.current.token).toBeNull();
      expect(mockClearToken).toHaveBeenCalled();
    });

    it('keeps a non-expired stored token', async () => {
      mockLoadToken.mockResolvedValue('valid-jwt');
      mockIsTokenExpired.mockReturnValue(false);

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      expect(result.current.token).toBe('valid-jwt');
      expect(mockClearToken).not.toHaveBeenCalled();
    });

    it('resolves to anonymous when loadToken itself rejects on bootstrap', async () => {
      mockLoadToken.mockRejectedValueOnce(new Error('storage unavailable'));
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));
      expect(result.current.token).toBeNull();
      warnSpy.mockRestore();
    });

    it('still resolves to anonymous when discarding an expired token fails to clear', async () => {
      mockLoadToken.mockResolvedValue('expired-jwt');
      mockIsTokenExpired.mockReturnValue(true);
      mockClearToken.mockRejectedValueOnce(new Error('locked'));
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));
      expect(result.current.token).toBeNull();
      warnSpy.mockRestore();
    });
  });

  describe('api-layer token callbacks (BUG-AUTH-001 / BUG-AUTH-005)', () => {
    it('awaits saveToken before updating state when API refresh fires', async () => {
      mockLoadToken.mockResolvedValue('old-jwt');
      let resolveSave: (() => void) | null = null;
      mockSaveToken.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSave = resolve;
          }),
      );

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.token).toBe('old-jwt'));

      // Grab the callback that the AuthProvider registered with the API layer.
      const refreshed = mockSetOnTokenRefreshed.mock.calls.at(-1)?.[0];
      expect(typeof refreshed).toBe('function');

      await act(async () => {
        refreshed?.('fresh-jwt', undefined, 'old-jwt');
      });

      // Save is in-flight — state must not have flipped yet.
      expect(mockSaveToken).toHaveBeenCalledWith('fresh-jwt');
      expect(result.current.token).toBe('old-jwt');

      await act(async () => {
        resolveSave?.();
      });

      await waitFor(() => expect(result.current.token).toBe('fresh-jwt'));
    });

    it('propagates server timezone from refresh response to userTimezone', async () => {
      // The refresh callback receives both the new token and the server's
      // stored IANA zone, so a zone corrected on another device reaches this
      // one at its next refresh rather than waiting for a re-login.
      //
      // This test used to assert that ``userTimezone`` read ``'UTC'`` after
      // bootstrap and only became real at the refresh. That was the bug
      // (#2847), pinned: a resumed session ran every "today" in the app on
      // UTC until something refreshed the token. The resumed zone is now
      // asserted below to be the one the device already had on record, and
      // the refresh's job here is narrowed to what it actually is — moving
      // an already-correct zone to a newer one.
      mockLoadToken.mockResolvedValue('old-jwt');
      mockLoadUserTimezone.mockResolvedValue('America/Denver');
      mockSaveToken.mockResolvedValue(undefined);

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('old-jwt'));
      expect(result.current.userTimezone).toBe('America/Denver');

      const refreshed = mockSetOnTokenRefreshed.mock.calls.at(-1)?.[0];
      expect(typeof refreshed).toBe('function');

      await act(async () => {
        refreshed?.('fresh-jwt', 'America/Los_Angeles', 'old-jwt');
      });

      await waitFor(() => expect(result.current.token).toBe('fresh-jwt'));
      expect(result.current.userTimezone).toBe('America/Los_Angeles');
      // ...and the new zone replaces the cached one, so the *next* cold start
      // resumes on it rather than on the zone it superseded.
      expect(mockSaveUserTimezone).toHaveBeenCalledWith('America/Los_Angeles');
    });

    it('falls back to UTC when refresh response omits timezone', async () => {
      // Legacy / mocked API responses may not include the field.
      mockLoadToken.mockResolvedValue('old-jwt');
      mockSaveToken.mockResolvedValue(undefined);

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('old-jwt'));

      const refreshed = mockSetOnTokenRefreshed.mock.calls.at(-1)?.[0];
      await act(async () => {
        refreshed?.('fresh-jwt', undefined, 'old-jwt');
      });

      await waitFor(() => expect(result.current.token).toBe('fresh-jwt'));
      expect(result.current.userTimezone).toBe('UTC');
    });

    it('leaves the token untouched when saveToken fails during onTokenRefreshed', async () => {
      mockLoadToken.mockResolvedValue('old-jwt');
      mockSaveToken.mockRejectedValueOnce(new Error('disk full'));
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('old-jwt'));

      const refreshed = mockSetOnTokenRefreshed.mock.calls.at(-1)?.[0];
      expect(typeof refreshed).toBe('function');

      await act(async () => {
        refreshed?.('fresh-jwt', undefined, 'old-jwt');
      });

      expect(mockSaveToken).toHaveBeenCalledWith('fresh-jwt');
      expect(result.current.token).toBe('old-jwt');
      warnSpy.mockRestore();
    });

    it('awaits clearToken before nulling state when API reports 401', async () => {
      mockLoadToken.mockResolvedValue('stored-jwt');
      let resolveClear: (() => void) | null = null;
      mockClearToken.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveClear = resolve;
          }),
      );

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.token).toBe('stored-jwt'));

      const unauthorized = mockSetOnUnauthorized.mock.calls.at(-1)?.[0];
      expect(typeof unauthorized).toBe('function');

      await act(async () => {
        // BUG-API-018: the API client now passes a structured reason.
        // ``session_expired`` matches the legacy "the token was rejected"
        // path this test pinned before the signature changed.
        unauthorized?.('session_expired');
      });

      // Clear is in-flight — state must not have flipped yet.
      expect(mockClearToken).toHaveBeenCalled();
      expect(result.current.token).toBe('stored-jwt');

      await act(async () => {
        resolveClear?.();
      });

      await waitFor(() => expect(result.current.token).toBeNull());
    });
  });

  /**
   * #2847 -- the calendar a resumed session comes back with.
   *
   * Cold start with a stored token used to set the token and flip to
   * ``authenticated`` without touching ``userTimezone``, so every "today" in
   * the app -- a habit's done state, its streak chip, the journal shelf's
   * done-count -- was computed in UTC. The server mints 30-day tokens renewed
   * at their half-life, so the wrong calendar could hold for up to fifteen
   * days, not the hour the report assumed. West of UTC that buckets
   * yesterday's evening completion into today, and the only remedy a user
   * could find was to log out and back in.
   *
   * The zone is read back from the device, not guessed from it: the value
   * cached here is the one the *server* last confirmed, so the #261 rule that
   * the stored zone is the only source still holds.
   */
  describe('resumed session carries its own calendar (#2847)', () => {
    it.each(['UTC', 'America/Los_Angeles'])(
      'marks the cached %s zone authoritative',
      async (zone) => {
        mockLoadToken.mockResolvedValue('stored-jwt');
        mockLoadUserTimezone.mockResolvedValue(zone);
        const { result } = renderHook(() => useAuth(), { wrapper });
        await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
        expect(result.current.userTimezoneReady).toBe(true);
        expect(isUserTimezonePending(getActiveUser())).toBe(false);
      },
    );

    it('keeps a legacy fallback provisional until a server-confirmed zone arrives', async () => {
      mockLoadToken.mockResolvedValue('stored-jwt');
      mockLoadUserTimezone.mockResolvedValue(null);
      mockRefreshSession.mockImplementation(() => new Promise(() => {}));
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
      expect(result.current.userTimezoneReady).toBe(false);
      expect(isUserTimezonePending(getActiveUser())).toBe(true);
      await act(async () => result.current.setUserTimezone('UTC'));
      expect(result.current.userTimezoneReady).toBe(true);
      expect(isUserTimezonePending(getActiveUser())).toBe(false);
    });

    it('resumes on the stored zone rather than the UTC default', async () => {
      mockLoadToken.mockResolvedValue('stored-jwt');
      mockLoadUserTimezone.mockResolvedValue('America/Los_Angeles');

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
      expect(result.current.userTimezone).toBe('America/Los_Angeles');
    });

    it('never paints an authenticated render on UTC when a zone is on record', async () => {
      // The assertion that matters is not the settled value but that no render
      // in between was authenticated *and* on UTC: one such render is one
      // habit tile painted "ACHIEVED TODAY!" on the wrong day.
      mockLoadToken.mockResolvedValue('stored-jwt');
      mockLoadUserTimezone.mockResolvedValue('America/Los_Angeles');

      const seen: Array<{ status: string; tz: string }> = [];
      const { result } = renderHook(
        () => {
          const ctx = useAuth();
          seen.push({ status: ctx.authStatus, tz: ctx.userTimezone });
          return ctx;
        },
        { wrapper },
      );

      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
      expect(seen.filter((r) => r.status === 'authenticated' && r.tz === 'UTC')).toEqual([]);
    });

    it('does not ask the network for a zone the device already has', async () => {
      // One AsyncStorage read, no round trip: /auth/refresh is rate-limited to
      // one call a minute and rotates the token, so it is the wrong thing to
      // spend on every cold start.
      mockLoadToken.mockResolvedValue('stored-jwt');
      mockLoadUserTimezone.mockResolvedValue('America/Los_Angeles');

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
      expect(mockRefreshSession).not.toHaveBeenCalled();
    });

    it('records the zone a login returns so the next cold start can resume on it', async () => {
      mockAuth.login.mockResolvedValue({
        token: 'login-jwt',
        user_id: 7,
        timezone: 'Europe/Berlin',
      });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));

      await act(async () => {
        await result.current.login('a@b.com', 'pw');
      });

      expect(result.current.userTimezone).toBe('Europe/Berlin');
      expect(mockSaveUserTimezone).toHaveBeenCalledWith('Europe/Berlin');
    });

    it('records a zone corrected through the context setter', async () => {
      // PUT /users/me/timezone echoes the stored zone back and the caller
      // pushes it here. Without persisting it, the correction would survive
      // only until the next cold start read back the zone it replaced.
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));

      act(() => {
        result.current.setUserTimezone('Pacific/Auckland');
      });

      expect(result.current.userTimezone).toBe('Pacific/Auckland');
      expect(mockSaveUserTimezone).toHaveBeenCalledWith('Pacific/Auckland');
    });

    it('backfills the zone over the wire for a session stored before the cache existed', async () => {
      // An install upgraded mid-session holds a token but no cached zone.
      // That is the reporter's own population, so it cannot be left to wait
      // for the token's half-life.
      mockLoadToken.mockResolvedValue('stored-jwt');
      mockLoadUserTimezone.mockResolvedValue(null);
      mockSaveToken.mockResolvedValue(undefined);
      mockRefreshSession.mockResolvedValue({
        token: 'fresh-jwt',
        user_id: 7,
        timezone: 'America/Los_Angeles',
      });

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.userTimezone).toBe('America/Los_Angeles'));
      expect(mockRefreshSession).toHaveBeenCalledWith('stored-jwt');
      expect(result.current.token).toBe('fresh-jwt');
      expect(mockSaveUserTimezone).toHaveBeenCalledWith('America/Los_Angeles');
    });

    it('leaves the backfill to the proactive refresh when the token is already due', async () => {
      // Two refreshes for one token would be one 429: /auth/refresh allows a
      // single call a minute, and the proactive path already fires the moment
      // a due token lands in state. The refresh is left in flight on purpose,
      // so the token cannot rotate out from under the count and both callers
      // are still aimed at the same credential when it is taken.
      mockLoadToken.mockResolvedValue('stored-jwt');
      mockLoadUserTimezone.mockResolvedValue(null);
      mockShouldRefreshToken.mockReturnValue(true);
      mockSaveToken.mockResolvedValue(undefined);
      mockRefreshSession.mockImplementation(() => new Promise(() => undefined));

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
      await act(async () => {
        await Promise.resolve();
      });

      expect(mockRefreshSession.mock.calls.filter(([t]) => t === 'stored-jwt')).toHaveLength(1);
    });

    it('stays authenticated when the backfill cannot reach the server', async () => {
      // Offline resume must still reach the user's data. The zone falls back
      // to the pre-#2847 default rather than to the device's own clock.
      mockLoadToken.mockResolvedValue('stored-jwt');
      mockLoadUserTimezone.mockResolvedValue(null);
      mockRefreshSession.mockRejectedValue(new Error('offline'));

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));
      expect(result.current.token).toBe('stored-jwt');
      expect(result.current.userTimezone).toBe('UTC');
    });

    it('drops a backfill that a session teardown won the race against', async () => {
      // The BUG-FRONTEND-INFRA-012 identity guard, reached from the new
      // caller: a backfill that resolves after the session it was issued for
      // ended must not resurrect it.
      mockLoadToken.mockResolvedValue('stored-jwt');
      mockLoadUserTimezone.mockResolvedValue(null);
      mockSaveToken.mockResolvedValue(undefined);
      let resolveRefresh:
        ((_r: { token: string; user_id: number; timezone: string }) => void) | null = null;
      mockRefreshSession.mockImplementation(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          }),
      );

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));

      await act(async () => {
        await result.current.logout();
      });
      expect(result.current.token).toBeNull();

      await act(async () => {
        resolveRefresh?.({ token: 'fresh-jwt', user_id: 7, timezone: 'America/Los_Angeles' });
      });

      expect(result.current.token).toBeNull();
      expect(result.current.authStatus).toBe('anonymous');
      expect(result.current.userTimezone).toBe('UTC');
    });

    it('clears the cached zone on logout so the next user does not inherit it', async () => {
      mockLoadToken.mockResolvedValue('stored-jwt');
      mockLoadUserTimezone.mockResolvedValue('America/Los_Angeles');

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('authenticated'));

      await act(async () => {
        await result.current.logout();
      });

      expect(mockClearUserTimezone).toHaveBeenCalled();
      expect(result.current.userTimezone).toBe('UTC');
    });
  });

  describe('proactive token refresh', () => {
    it('refreshes immediately when token is within the refresh buffer', async () => {
      mockLoadToken.mockResolvedValue('near-expiry-jwt');
      mockIsTokenExpired.mockReturnValue(false);
      mockShouldRefreshToken.mockReturnValue(true);
      mockRefreshSession.mockResolvedValue({ token: 'refreshed-jwt', user_id: 1 });

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.token).toBe('refreshed-jwt'));

      expect(mockRefreshSession).toHaveBeenCalledWith('near-expiry-jwt');
      expect(mockSaveToken).toHaveBeenCalledWith('refreshed-jwt');
    });

    it('does not crash when proactive refresh fails', async () => {
      mockLoadToken.mockResolvedValue('near-expiry-jwt');
      mockIsTokenExpired.mockReturnValue(false);
      mockShouldRefreshToken.mockReturnValue(true);
      mockRefreshSession.mockRejectedValue(new Error('network error'));

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      // Token should remain as-is when refresh fails
      expect(result.current.token).toBe('near-expiry-jwt');
    });

    // BUG-FRONTEND-INFRA-020: assert we set a timer tied to
    // ``exp - REFRESH_BUFFER_SECONDS`` and only fire ``silentRefresh`` once
    // when that deadline passes — not on every re-render or auth-state tick.
    it('fires silentRefresh exactly once when the REFRESH_BUFFER_SECONDS deadline elapses', async () => {
      mockLoadToken.mockResolvedValue('fresh-jwt');
      mockIsTokenExpired.mockReturnValue(false);
      mockShouldRefreshToken.mockReturnValue(false);
      const nowSec = Math.floor(Date.now() / 1000);
      // Expires 10 minutes from now — REFRESH_BUFFER_SECONDS (5m) before
      // that is 5 minutes from now; advancing fake timers past that mark
      // should trigger exactly one refresh call.
      (
        require('@/utils/token') as { decodeJwtPayload: jest.Mock }
      ).decodeJwtPayload.mockReturnValue({
        exp: nowSec + 600,
      });
      mockRefreshSession.mockResolvedValue({ token: 'refreshed-jwt', user_id: 1 });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('fresh-jwt'));

      // Not yet past the buffer → no refresh.
      expect(mockRefreshSession).not.toHaveBeenCalled();

      await act(async () => {
        // Advance past the scheduled refresh point (5 minutes + 1s).
        jest.advanceTimersByTime(5 * 60 * 1000 + 1000);
      });

      await waitFor(() => expect(mockRefreshSession).toHaveBeenCalledTimes(1));
    });

    // #2804: ``setTimeout`` treats a delay above 2^31-1 ms (~24.8 days) as
    // zero and fires at once. A 30-day token renews at its 15-day half-life,
    // which fits, but the scheduler must clamp and re-arm rather than trust
    // the arithmetic -- a refresh storm against a 1/minute endpoint is the
    // failure mode.
    it('re-arms instead of refreshing early when the deadline exceeds the setTimeout ceiling', async () => {
      const DAY_MS = 24 * 60 * 60 * 1000;
      const SETTIMEOUT_CEILING_MS = 2 ** 31 - 1;
      mockLoadToken.mockResolvedValue('long-lived-jwt');
      mockIsTokenExpired.mockReturnValue(false);
      mockShouldRefreshToken.mockReturnValue(false);
      const nowSec = Math.floor(Date.now() / 1000);
      // 60-day token: half-life is 30 days out, past the ceiling.
      (
        require('@/utils/token') as { decodeJwtPayload: jest.Mock }
      ).decodeJwtPayload.mockReturnValue({
        exp: nowSec + 60 * (DAY_MS / 1000),
        iat: nowSec,
      });
      mockRefreshSession.mockResolvedValue({ token: 'refreshed-jwt', user_id: 1 });

      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('long-lived-jwt'));

      await act(async () => {
        jest.advanceTimersByTime(SETTIMEOUT_CEILING_MS + 1000);
      });
      // The clamped timer fired, but the deadline is still days away.
      expect(mockRefreshSession).not.toHaveBeenCalled();

      await act(async () => {
        jest.advanceTimersByTime(30 * DAY_MS - SETTIMEOUT_CEILING_MS + 1000);
      });

      await waitFor(() => expect(mockRefreshSession).toHaveBeenCalledTimes(1));
      expect(mockRefreshSession).toHaveBeenCalledWith('long-lived-jwt');
    });
  });

  // BUG-FRONTEND-INFRA-012: logout edge cases. The single integration test
  // documented here exercises the full logout lifecycle rather than spot-
  // checking internals — matching how users actually hit these paths.
  describe('logout lifecycle (BUG-012)', () => {
    it('settles the token to null when two logout calls race, each tearing down independently', async () => {
      mockLoadToken.mockResolvedValue('existing-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('existing-jwt'));

      await act(async () => {
        await Promise.all([result.current.logout(), result.current.logout()]);
      });

      // Teardown is idempotent, not deduplicated: each logout runs its own
      // clearToken, and the session still settles cleanly to a null token.
      expect(result.current.token).toBeNull();
      expect(mockClearToken).toHaveBeenCalledTimes(2);
    });

    it('survives a logout that fires while a token refresh is in flight', async () => {
      mockLoadToken.mockResolvedValue('existing-jwt');
      let resolveRefresh: ((value: { token: string; user_id: number }) => void) | null = null;
      mockRefreshSession.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          }),
      );
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('existing-jwt'));

      const refreshed = mockSetOnTokenRefreshed.mock.calls.at(-1)?.[0];
      await act(async () => {
        await result.current.logout();
      });
      expect(result.current.token).toBeNull();

      // Mid-flight refresh completes AFTER logout — do not resurrect the session.
      await act(async () => {
        resolveRefresh?.({ token: 'late-jwt', user_id: 1 });
        refreshed?.('late-jwt', undefined, 'existing-jwt');
      });
      await waitFor(() => expect(result.current.token).toBeNull());
    });

    it('cleanly round-trips logout → login in a single session', async () => {
      mockLoadToken.mockResolvedValue('first-jwt');
      mockAuth.login.mockResolvedValue({ token: 'second-jwt', user_id: 2 });
      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.token).toBe('first-jwt'));
      await act(async () => {
        await result.current.logout();
      });
      expect(result.current.token).toBeNull();

      await act(async () => {
        await result.current.login('new@test.com', 'p'); // pragma: allowlist secret
      });
      expect(result.current.token).toBe('second-jwt');
    });

    it('a stale in-flight refresh must not clobber a fresh re-login token', async () => {
      mockLoadToken.mockResolvedValue('existing-jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('existing-jwt'));

      const refreshed = mockSetOnTokenRefreshed.mock.calls.at(-1)?.[0];
      mockAuth.login.mockResolvedValue({ token: 'second-jwt', user_id: 2 });

      await act(async () => {
        await result.current.logout();
      });
      await act(async () => {
        await result.current.login('new@test.com', 'p'); // pragma: allowlist secret
      });
      expect(result.current.token).toBe('second-jwt');

      await act(async () => {
        refreshed?.('late-jwt', undefined, 'existing-jwt');
      });

      expect(result.current.token).toBe('second-jwt');
      expect(mockSaveToken).not.toHaveBeenCalledWith('late-jwt');
    });

    it('a stale save that resolves after re-login must not clobber the token', async () => {
      mockLoadToken.mockResolvedValue('existing-jwt');
      let resolveSave: (() => void) | null = null;
      mockSaveToken.mockImplementationOnce(
        () =>
          new Promise<void>((resolve) => {
            resolveSave = resolve;
          }),
      );
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('existing-jwt'));

      const refreshed = mockSetOnTokenRefreshed.mock.calls.at(-1)?.[0];
      mockAuth.login.mockResolvedValue({ token: 'second-jwt', user_id: 2 });

      act(() => {
        refreshed?.('late-jwt', undefined, 'existing-jwt');
      });

      await act(async () => {
        await result.current.logout();
      });
      await act(async () => {
        await result.current.login('new@test.com', 'p'); // pragma: allowlist secret
      });
      expect(result.current.token).toBe('second-jwt');

      await act(async () => {
        resolveSave?.();
      });

      expect(result.current.token).toBe('second-jwt');
    });

    it('a stale in-flight proactive refresh must not clobber a fresh re-login token', async () => {
      mockLoadToken.mockResolvedValue('existing-jwt');
      // Only the stale session is due for a proactive refresh; the fresh
      // login token is not, so no second refresh races the assertion.
      mockShouldRefreshToken.mockImplementation((t: string) => t === 'existing-jwt');
      let resolveRefresh: ((value: { token: string; user_id: number }) => void) | null = null;
      mockRefreshSession.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveRefresh = resolve;
          }),
      );
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('existing-jwt'));

      expect(mockRefreshSession).toHaveBeenCalledWith('existing-jwt');
      mockAuth.login.mockResolvedValue({ token: 'second-jwt', user_id: 2 });

      await act(async () => {
        await result.current.logout();
      });
      await act(async () => {
        await result.current.login('new@test.com', 'p'); // pragma: allowlist secret
      });
      expect(result.current.token).toBe('second-jwt');

      await act(async () => {
        resolveRefresh?.({ token: 'late-jwt', user_id: 1 });
      });

      expect(result.current.token).toBe('second-jwt');
    });
  });

  // BUG-FE-STATE-001: every logout path — explicit logout and the re-auth
  // sheet's "sign out instead" button — must wipe the in-memory stores AND
  // the AsyncStorage keys that act as persistent caches so the next user on
  // the device doesn't inherit the previous user's data.
  describe('logout clears all user state (BUG-FE-STATE-001)', () => {
    it('calls resetAllStores from the registry on explicit logout', async () => {
      const resetSpy = jest.spyOn(require('@/store/registry'), 'resetAllStores');
      mockLoadToken.mockResolvedValue('jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('jwt'));

      await act(async () => {
        await result.current.logout();
      });

      expect(resetSpy).toHaveBeenCalledTimes(1);
      resetSpy.mockRestore();
    });

    it('calls resetAllStores when the user dismisses the re-auth sheet', async () => {
      const resetSpy = jest.spyOn(require('@/store/registry'), 'resetAllStores');
      mockLoadToken.mockResolvedValue('jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('jwt'));

      await act(async () => {
        await result.current.dismissReauth();
      });

      expect(resetSpy).toHaveBeenCalledTimes(1);
      expect(result.current.authStatus).toBe('anonymous');
      resetSpy.mockRestore();
    });

    it('does NOT reset stores on a 401-triggered reauth-required transition', async () => {
      // A 401 is a hint that the session went stale, not that the user is
      // done with the app. Keep their in-memory habits/stages around so the
      // ReauthSheet feels like a single-modal interruption, not a logout.
      const resetSpy = jest.spyOn(require('@/store/registry'), 'resetAllStores');
      mockLoadToken.mockResolvedValue('jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('jwt'));

      await act(async () => {
        result.current.onUnauthorized();
      });

      await waitFor(() => expect(result.current.authStatus).toBe('reauth-required'));
      expect(resetSpy).not.toHaveBeenCalled();
      resetSpy.mockRestore();
    });

    it('calls resetLlmApiKey on explicit logout', async () => {
      mockLoadToken.mockResolvedValue('jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('jwt'));

      await act(async () => {
        await result.current.logout();
      });

      expect(mockResetLlmApiKey).toHaveBeenCalledTimes(1);
    });

    it('calls resetLlmApiKey when the user dismisses the re-auth sheet', async () => {
      mockLoadToken.mockResolvedValue('jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('jwt'));

      await act(async () => {
        await result.current.dismissReauth();
      });

      expect(mockResetLlmApiKey).toHaveBeenCalledTimes(1);
    });

    it('does NOT call resetLlmApiKey on a 401-triggered reauth-required transition', async () => {
      mockLoadToken.mockResolvedValue('jwt');
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.token).toBe('jwt'));

      await act(async () => {
        result.current.onUnauthorized();
      });

      await waitFor(() => expect(result.current.authStatus).toBe('reauth-required'));
      expect(mockResetLlmApiKey).not.toHaveBeenCalled();
    });
  });

  describe('confirmPasswordReset (SPEC plans/SPEC.md)', () => {
    it('persists the new token, updates state, and lands authenticated', async () => {
      mockAuth.confirmPasswordReset.mockResolvedValue({
        token: 'reset-jwt',
        user_id: 7,
        timezone: 'America/Los_Angeles',
      });
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      await act(async () => {
        await result.current.confirmPasswordReset('a'.repeat(43), 'new-password-123');
      });

      // applyAuthResponse: persistence-first ordering (BUG-AUTH-005)
      expect(mockSaveToken).toHaveBeenCalledWith('reset-jwt');
      expect(result.current.token).toBe('reset-jwt');
      expect(result.current.userTimezone).toBe('America/Los_Angeles');
      expect(result.current.authStatus).toBe('authenticated');
      expect(mockAuth.confirmPasswordReset).toHaveBeenCalledWith({
        token: 'a'.repeat(43),
        new_password: 'new-password-123', // pragma: allowlist secret
      });
    });

    it('falls back to UTC when the reset response omits timezone', async () => {
      mockAuth.confirmPasswordReset.mockResolvedValue({
        token: 'reset-jwt',
        user_id: 7,
      });
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      await act(async () => {
        await result.current.confirmPasswordReset('b'.repeat(43), 'longenough');
      });

      expect(result.current.userTimezone).toBe('UTC');
      expect(result.current.authStatus).toBe('authenticated');
    });

    it('propagates the API error so the screen can surface a friendly message', async () => {
      const failure = Object.assign(new Error('bad'), {
        status: 400,
        detail: 'invalid_or_expired_token',
      });
      mockAuth.confirmPasswordReset.mockRejectedValue(failure);
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));

      await expect(
        act(async () => {
          await result.current.confirmPasswordReset('c'.repeat(43), 'longenough');
        }),
      ).rejects.toThrow('bad');
      // The state machine must NOT flip to authenticated on failure.
      expect(result.current.authStatus).toBe('anonymous');
      expect(result.current.token).toBeNull();
      expect(mockSaveToken).not.toHaveBeenCalled();
    });
  });

  // BUG-FE-STATE-001 follow-up: a failed clearToken() on logout/401 left the JWT on disk, resurrecting on cold start.
  describe('logout-pending marker survives a failed clearToken (BUG-FE-STATE-001)', () => {
    it('arms the marker when logout fails to clear, then wipes the stale token on next launch', async () => {
      mockLoadToken.mockResolvedValue('existing-jwt');
      mockClearToken.mockRejectedValueOnce(new Error('SecureStore unavailable'));
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      const launch1 = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(launch1.result.current.token).toBe('existing-jwt'));

      await act(async () => {
        await launch1.result.current.logout();
      });

      expect(mockMarkLogoutPending).toHaveBeenCalled();
      expect(launch1.result.current.authStatus).toBe('anonymous');
      launch1.unmount();

      mockIsLogoutPending.mockResolvedValueOnce(true);
      mockLoadToken.mockResolvedValue('existing-jwt');
      const launch2 = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(launch2.result.current.authStatus).toBe('anonymous'));
      expect(launch2.result.current.token).toBeNull();
      expect(mockClearToken).toHaveBeenCalledTimes(2);
      expect(mockClearLogoutPending).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('arms the marker when a 401 reauth fails to clear, then lands anonymous on next launch', async () => {
      mockLoadToken.mockResolvedValue('existing-jwt');
      mockClearToken.mockRejectedValueOnce(new Error('SecureStore unavailable'));
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      const launch1 = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(launch1.result.current.authStatus).toBe('authenticated'));

      const unauthorized = mockSetOnUnauthorized.mock.calls.at(-1)?.[0];
      await act(async () => {
        unauthorized?.('session_expired');
      });

      await waitFor(() => expect(launch1.result.current.authStatus).toBe('reauth-required'));
      expect(mockMarkLogoutPending).toHaveBeenCalled();
      launch1.unmount();

      mockIsLogoutPending.mockResolvedValueOnce(true);
      mockLoadToken.mockResolvedValue('existing-jwt');
      const launch2 = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(launch2.result.current.authStatus).toBe('anonymous'));
      expect(launch2.result.current.token).toBeNull();
      expect(mockClearLogoutPending).toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('keeps the marker armed when the bootstrap re-clear also fails', async () => {
      mockIsLogoutPending.mockResolvedValueOnce(true);
      mockLoadToken.mockResolvedValue('existing-jwt');
      mockClearToken.mockRejectedValueOnce(new Error('still unavailable'));
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));
      expect(result.current.token).toBeNull();
      expect(mockClearLogoutPending).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });

    it('login success clears the logout-pending marker', async () => {
      mockAuth.login.mockResolvedValue({ token: 'new-jwt', user_id: 1 });
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));

      await act(async () => {
        await result.current.login('user@test.com', 'password123');
      });

      expect(mockClearLogoutPending).toHaveBeenCalled();
      expect(result.current.authStatus).toBe('authenticated');
    });

    it('still lands authenticated when clearing the logout-pending marker rejects', async () => {
      mockAuth.login.mockResolvedValue({ token: 'new-jwt', user_id: 1 });
      mockClearLogoutPending.mockRejectedValueOnce(new Error('disk full'));
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
      const { result } = renderHook(() => useAuth(), { wrapper });
      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));

      await act(async () => {
        await result.current.login('user@test.com', 'password123');
      });

      expect(result.current.authStatus).toBe('authenticated');
      expect(result.current.token).toBe('new-jwt');
      warnSpy.mockRestore();
    });

    it('does not arm the marker when discarding an expired stored token fails to clear', async () => {
      mockLoadToken.mockResolvedValue('expired-jwt');
      mockIsTokenExpired.mockReturnValue(true);
      mockClearToken.mockRejectedValueOnce(new Error('locked'));
      const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

      const { result } = renderHook(() => useAuth(), { wrapper });

      await waitFor(() => expect(result.current.authStatus).toBe('anonymous'));
      expect(mockMarkLogoutPending).not.toHaveBeenCalled();
      warnSpy.mockRestore();
    });
  });
});

describe('decline migration provenance before owner replacement', () => {
  it('authenticates without stamping when legacy provenance cannot be recorded', async () => {
    const provenance = jest
      .spyOn(declineOwnership, 'preserveLegacyDeclineOwner')
      .mockResolvedValueOnce(false);
    const stamp = jest.spyOn(userScope, 'saveDeviceOwner');
    mockAuth.login.mockResolvedValue({ token: 'new-jwt', user_id: 7 });
    const { result } = renderHook(() => useAuth(), { wrapper });
    await waitFor(() => expect(result.current.authStatus).not.toBe('loading'));
    await act(async () => {
      await result.current.login('owner@test.com', 'password123');
    });
    expect(result.current.token).toBe('new-jwt');
    expect(getActiveUser()).toBe(7);
    expect(stamp).not.toHaveBeenCalled();
    provenance.mockRestore();
    stamp.mockRestore();
  });
});
