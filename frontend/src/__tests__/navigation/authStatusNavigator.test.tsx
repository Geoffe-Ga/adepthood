/* eslint-env jest */
/* global describe, it, expect, beforeEach, jest */
/**
 * BUG-NAV-001 / BUG-NAV-002: the root navigator used to gate on the raw
 * ``token`` field, so any transient 401 that nulled the token also
 * unmounted BottomTabs and landed the user on Signup. With the explicit
 * ``authStatus`` state machine, a 401 transitions to ``'reauth-required'``
 * — RootStack stays mounted and the re-auth sheet appears as an overlay.
 *
 * These tests exercise the navigator gate directly rather than going
 * through the full React Navigation tree so they stay focused on the
 * state-machine → navigator contract.
 */
jest.mock('@react-navigation/native', () => {
  const React = require('react');
  // navTheme (via App.tsx) extends DefaultTheme, so the mock must expose it.
  const { mockDefaultTheme, mockDarkTheme } = require('@/test-utils/navMocks');
  return {
    __esModule: true,
    NavigationContainer: ({ children }: { children: React.ReactNode }) =>
      React.createElement(React.Fragment, null, children),
    useNavigation: () => ({ navigate: jest.fn(), getParent: () => undefined }),
    useRoute: () => ({ params: undefined }),
    useFocusEffect: (fn: () => void) => fn(),
    DefaultTheme: mockDefaultTheme,
    DarkTheme: mockDarkTheme,
  };
});

jest.mock('@/navigation/RootStack', () => {
  const React = require('react');
  const { Text } = require('react-native');
  const RootStackMock = () => React.createElement(Text, { testID: 'root-stack' }, 'RootStack');
  return { __esModule: true, default: RootStackMock };
});

jest.mock('@/features/Auth/GetStartedScreen', () => {
  const React = require('react');
  const { Text } = require('react-native');
  const GetStartedMock = () =>
    React.createElement(Text, { testID: 'get-started-screen' }, 'GetStarted');
  return { __esModule: true, default: GetStartedMock };
});

jest.mock('@/features/Auth/LoginScreen', () => {
  const React = require('react');
  const { Text } = require('react-native');
  const LoginMock = () => React.createElement(Text, { testID: 'login-screen' }, 'Login');
  return { __esModule: true, default: LoginMock };
});

jest.mock('@/features/Auth/SignupScreen', () => {
  const React = require('react');
  const { Text } = require('react-native');
  const SignupMock = () => React.createElement(Text, { testID: 'signup-screen' }, 'Signup');
  return { __esModule: true, default: SignupMock };
});

jest.mock('@react-navigation/native-stack', () => {
  const React = require('react');
  return {
    __esModule: true,
    createNativeStackNavigator: () => ({
      // A bare-bones stand-in: ``Navigator`` renders the first child's
      // component, which is enough for the "is AuthNavigator mounted?" test.
      Navigator: ({ children }: { children: React.ReactNode }) => {
        const first = React.Children.toArray(children)[0] as React.ReactElement<{
          component: React.ComponentType;
        }>;
        if (!first) return null;
        const Component = first.props.component;
        return React.createElement(Component);
      },
      Screen: () => null,
    }),
  };
});

jest.mock('@/components/FeatureErrorBoundary', () => {
  const React = require('react');
  const { View } = require('react-native');
  const Boundary = ({ children }: { children: React.ReactNode }) =>
    React.createElement(View, null, children);
  return { __esModule: true, FeatureErrorBoundary: Boundary };
});

import { render, act } from '@testing-library/react-native';
import React from 'react';

import { RootNavigator } from '@/App';
import * as AuthContextModule from '@/context/AuthContext';
import type { AuthStatus } from '@/context/AuthContext';
import { useDepthPreferencesStore } from '@/store/useDepthPreferencesStore';
import { useWelcomeStore } from '@/store/useWelcomeStore';

type MockAuth = {
  token: string | null;
  authStatus: AuthStatus;
  // ``userTimezone`` mirrors the production AuthContextValue default so a
  // navigator render at any auth state has a non-null TZ string available.
  userTimezone: string;
  userTimezoneReady: boolean;
  recoverUserTimezone: jest.Mock;
  setUserTimezone: jest.Mock;
  login: jest.Mock;
  signup: jest.Mock;
  loginWithGoogle: jest.Mock;
  loginWithApple: jest.Mock;
  loginWithWorkshop: jest.Mock;
  logout: jest.Mock;
  onUnauthorized: jest.Mock;
  dismissReauth: jest.Mock;
  confirmPasswordReset: jest.Mock;
};

function buildAuth(overrides: Partial<MockAuth> = {}): MockAuth {
  return {
    token: null,
    authStatus: 'anonymous',
    userTimezone: 'UTC',
    userTimezoneReady: true,
    recoverUserTimezone: jest.fn(() => Promise.resolve()),
    setUserTimezone: jest.fn(),
    login: jest.fn(() => Promise.resolve()),
    signup: jest.fn(() => Promise.resolve()),
    loginWithGoogle: jest.fn(() => Promise.resolve({ kind: 'success' })),
    loginWithApple: jest.fn(() => Promise.resolve({ kind: 'success' })),
    loginWithWorkshop: jest.fn(() => Promise.resolve({ kind: 'success' })),
    logout: jest.fn(() => Promise.resolve()),
    onUnauthorized: jest.fn(),
    dismissReauth: jest.fn(() => Promise.resolve()),
    confirmPasswordReset: jest.fn(() => Promise.resolve()),
    ...overrides,
  };
}

function mockAuthStatus(status: AuthStatus, token: string | null = null) {
  jest.spyOn(AuthContextModule, 'useAuth').mockReturnValue(
    buildAuth({
      authStatus: status,
      token,
    }),
  );
}

beforeEach(() => {
  jest.restoreAllMocks();
  // This suite asserts the authStatus → navigator contract, not the #836
  // first-run welcome gate. Seed the welcome flag as seen so an authenticated
  // render lands on the shell rather than the WelcomeScreen.
  act(() => useWelcomeStore.setState({ hasSeenWelcome: true }));
  // Likewise the device copy of the screen choices counts as read; its own
  // gate is pinned in welcomeGate.test.tsx.
  act(() => useDepthPreferencesStore.setState({ cacheReady: true }));
});

describe('RootNavigator gated on authStatus (BUG-NAV-001 / BUG-NAV-002)', () => {
  it("mounts the BootSplash only while authStatus is 'loading'", () => {
    mockAuthStatus('loading');
    const { getByTestId, queryByTestId } = render(<RootNavigator />);
    expect(getByTestId('auth-loading')).toBeTruthy();
    expect(queryByTestId('root-stack')).toBeNull();
  });

  // The anonymous stack now opens on the pre-auth Gumroad surface; the
  // navigator stub renders only the FIRST declared screen, so this also
  // pins GetStarted as the initial route rather than Login.
  it("mounts the AuthNavigator on GetStarted when authStatus is 'anonymous'", () => {
    mockAuthStatus('anonymous');
    const { getByTestId, queryByTestId } = render(<RootNavigator />);
    expect(getByTestId('get-started-screen')).toBeTruthy();
    expect(queryByTestId('login-screen')).toBeNull();
    expect(queryByTestId('root-stack')).toBeNull();
    expect(queryByTestId('reauth-sheet')).toBeNull();
  });

  it("mounts RootStack (no overlay) when authStatus is 'authenticated'", () => {
    mockAuthStatus('authenticated', 'jwt');
    const { getByTestId, queryByTestId } = render(<RootNavigator />);
    expect(getByTestId('root-stack')).toBeTruthy();
    expect(queryByTestId('reauth-sheet')).toBeNull();
    expect(queryByTestId('login-screen')).toBeNull();
    expect(queryByTestId('get-started-screen')).toBeNull();
  });

  it("mounts RootStack *and* the re-auth sheet when authStatus is 'reauth-required'", () => {
    mockAuthStatus('reauth-required');
    const { getByTestId } = render(<RootNavigator />);
    // Critical: RootStack stays mounted — do NOT boot the user to Signup.
    expect(getByTestId('root-stack')).toBeTruthy();
    // Overlay surfaces the re-auth prompt without tearing down tabs.
    expect(getByTestId('reauth-sheet')).toBeTruthy();
  });

  it('keeps RootStack mounted across an authenticated → reauth-required transition', () => {
    mockAuthStatus('authenticated', 'jwt');
    const { getByTestId, rerender } = render(<RootNavigator />);
    expect(getByTestId('root-stack')).toBeTruthy();

    mockAuthStatus('reauth-required');
    rerender(<RootNavigator />);
    // RootStack must still be there — we never unmount it for a 401.
    expect(getByTestId('root-stack')).toBeTruthy();
    expect(getByTestId('reauth-sheet')).toBeTruthy();
  });
});
