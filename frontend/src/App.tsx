// frontend/src/App.tsx

import { NavigationContainer } from '@react-navigation/native';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import React, { useCallback, useState } from 'react';
import { ActivityIndicator, ScrollView, StatusBar, StyleSheet, Text, View } from 'react-native';
import { SafeAreaProvider, SafeAreaView } from 'react-native-safe-area-context';

import { ErrorBoundary } from './components/ErrorBoundary';
import { FeatureErrorBoundary } from './components/FeatureErrorBoundary';
import { OfflineBanner } from './components/OfflineBanner';
import { ToastProvider } from './components/ToastProvider';
import { CONFIG_ERROR } from './config';
import { ApiKeyProvider } from './context/ApiKeyContext';
import { AuthProvider, useAuth } from './context/AuthContext';
import { NetworkStatusProvider } from './context/NetworkStatusContext';
import { ThemeProvider, useTheme } from './design/ThemeContext';
import { colors, SPACING } from './design/tokens';
import CancelResetScreen from './features/Auth/CancelResetScreen';
import ForgotPasswordScreen from './features/Auth/ForgotPasswordScreen';
import GetStartedScreen from './features/Auth/GetStartedScreen';
import LoginScreen from './features/Auth/LoginScreen';
import { ReauthSheet } from './features/Auth/ReauthSheet';
import ResetPasswordScreen from './features/Auth/ResetPasswordScreen';
import SignupScreen from './features/Auth/SignupScreen';
import type { ScreenFlags } from './features/Depth/screens';
import { useProgramAnchorSync } from './features/Program/useProgramAnchorSync';
import { UploadQueueIndicator } from './features/Seed/UploadQueueIndicator';
import { completeWelcome } from './features/Welcome/completeWelcome';
import { useReturningScreenChooser } from './features/Welcome/useReturningScreenChooser';
import { WelcomeScreen } from './features/Welcome/WelcomeScreen';
import { useLockPortraitUp } from './hooks/useLockPortraitUp';
import { linking } from './navigation/linking';
import RootStack from './navigation/RootStack';
import { navThemeFor } from './navigation/theme';
import { useScreenFlags } from './navigation/useScreenFlags';
import { useCachedDepthPreferencesReady } from './store/useDepthPreferencesStore';
import { useHydrateProgramStore } from './store/useProgramStore';
import { useFirstRun } from './store/useWelcomeStore';

type AuthStackParamList = {
  GetStarted: undefined;
  Login: undefined;
  // ``licenseKey`` seeds the signup form for a buyer arriving with a key in
  // hand; undefined for the plain "I have a license key" tap.
  Signup: { licenseKey?: string } | undefined;
  ForgotPassword: undefined;
  ResetPassword: { token?: string } | undefined;
  CancelReset: { token?: string } | undefined;
};

// The deep-linking config lives in ``navigation/linking`` so screen tests can
// resolve real deep-link params without loading the whole app tree (#2958).
export { linking };

const AuthStack = createNativeStackNavigator<AuthStackParamList>();

function AuthNavigator() {
  return (
    <AuthStack.Navigator screenOptions={{ headerShown: false }}>
      {/* Declared first, so an anonymous visitor opens on the pre-auth
          Get Started surface rather than a log-in form for an account
          they do not have yet. */}
      <AuthStack.Screen name="GetStarted" component={GetStartedScreen} />
      <AuthStack.Screen name="Login" component={LoginScreen} />
      <AuthStack.Screen name="Signup" component={SignupScreen} />
      <AuthStack.Screen name="ForgotPassword" component={ForgotPasswordScreen} />
      <AuthStack.Screen name="ResetPassword" component={ResetPasswordScreen} />
      <AuthStack.Screen name="CancelReset" component={CancelResetScreen} />
    </AuthStack.Navigator>
  );
}

/**
 * BUG-NAV-001 / BUG-NAV-002: gate on the explicit ``authStatus`` state
 * machine — never on raw ``token``. A transient 401 now transitions to
 * ``'reauth-required'`` instead of nulling the token, so RootStack stays
 * mounted and the ``ReauthSheet`` overlay asks the user to re-authenticate
 * in place. The ``'loading'`` branch is a one-shot cold-start splash; the
 * state machine guarantees we never rewind into it mid-session, so the
 * navigator cannot collapse to a spinner on StrictMode double-invoke or
 * hot reload.
 *
 * BUG-FRONTEND-INFRA-002 / 003 / 022 — keying the authed vs. anon subtrees
 * on distinct keys forces a full remount on login/logout, which clears
 * tab state, stale route params, and route state that ``CommonActions.reset``
 * would otherwise miss.
 */
/**
 * Program welcome gate (#836). On first run — once the persisted
 * ``hasSeenWelcome`` flag has resolved to unset — the editorial intro and the
 * screen chooser (#4017) show above the app shell. Begin saves the chosen
 * screens and *then* persists the flag; Skip persists the flag alone, keeping
 * every screen on. Either flips ``isFirstRun`` to false and swaps to the app
 * shell, which lands on the first screen still shown — the Journal home unless
 * it was set aside. Returning users (flag set) never see it; before hydration
 * ``isFirstRun`` is false, so the shell renders without a flash.
 *
 * The shell itself waits, on the cold-start splash, for the device's copy of
 * the account's last-known screen choices (#4047 follow-up), so it opens on
 * the screens the person kept instead of flashing the Journal home until the
 * server answers. A device with no copy opens on the defaults, as before.
 *
 * An account that saw the welcome before the chooser existed is offered the
 * chooser once, on its own (#4047 follow-up), with its switches where the
 * account already has them; Begin or Skip records it answered for good.
 */
function WelcomeGate(): React.JSX.Element {
  const { token } = useAuth();
  const { isFirstRun, markSeen, needsScreenChooser, markScreenChooserSeen } = useFirstRun(token);
  const screenChoicesReady = useCachedDepthPreferencesReady();
  const chooser = useReturningScreenChooser(token, needsScreenChooser);
  const onComplete = useCallback(
    (choices: ScreenFlags | null) => void completeWelcome(choices, token ?? undefined, markSeen),
    [token, markSeen],
  );
  const onChooserComplete = useCallback(
    (choices: ScreenFlags | null) =>
      void completeWelcome(choices, token ?? undefined, markScreenChooserSeen),
    [token, markScreenChooserSeen],
  );
  const waiting = !screenChoicesReady || chooser === 'pending';
  const shellShown = useLatch(!isFirstRun && !waiting && chooser !== 'show');
  if (isFirstRun) {
    return <WelcomeScreen onComplete={onComplete} />;
  }
  // The splash is the cold start's only. Once the shell has opened, an account
  // switched over a mounted screen (the reauth sheet) re-reads its choices
  // under the shell rather than tearing it down, which would remount every
  // screen and drop the person on the landing tab.
  if (waiting && !shellShown) {
    return (
      <View style={styles.loading} testID="screen-choices-loading">
        <ActivityIndicator size="large" />
      </View>
    );
  }
  if (chooser === 'show') {
    return <ReturningScreenChooser onComplete={onChooserComplete} />;
  }
  return <RootStack key="auth" />;
}

/** True from the first render where ``value`` is true, and for good after. */
function useLatch(value: boolean): boolean {
  const [latched, setLatched] = useState(value);
  // Adjusting state while rendering, React's pattern for state derived from a
  // prop: the next render already carries the latch, with no effect between.
  if (value && !latched) setLatched(true);
  return latched || value;
}

/** The chooser on its own, its switches seeded from the account's confirmed choices. */
function ReturningScreenChooser({
  onComplete,
}: {
  onComplete: (_choices: ScreenFlags | null) => void;
}): React.JSX.Element {
  const current = useScreenFlags();
  // Seeded once: the draft is the chooser's own from here on.
  const [initialChoices] = useState(current);
  return (
    <WelcomeScreen onComplete={onComplete} variant="returning" initialChoices={initialChoices} />
  );
}

export function RootNavigator(): React.JSX.Element {
  const { authStatus } = useAuth();

  if (authStatus === 'loading') {
    return (
      <View style={styles.loading} testID="auth-loading">
        <ActivityIndicator size="large" />
      </View>
    );
  }

  if (authStatus === 'anonymous') {
    return (
      <FeatureErrorBoundary name="Auth">
        <AuthNavigator key="anon" />
      </FeatureErrorBoundary>
    );
  }

  // ``'authenticated'`` or ``'reauth-required'`` — RootStack stays mounted
  // in both cases; the overlay only appears when we need the user to sign
  // back in.
  return (
    <FeatureErrorBoundary name="App">
      <WelcomeGate />
      {authStatus === 'reauth-required' ? <ReauthSheet /> : null}
    </FeatureErrorBoundary>
  );
}

function ConfigErrorScreen({ message }: { message: string }): React.JSX.Element {
  return (
    <SafeAreaProvider>
      <SafeAreaView style={styles.safeArea}>
        <ScrollView contentContainerStyle={styles.configError} testID="config-error">
          <Text style={styles.configErrorHeading}>Configuration error</Text>
          <Text style={styles.configErrorMessage}>{message}</Text>
          {/* BUG-FRONTEND-INFRA-018: the production deployment recipe lives in
              ``DEPLOYMENT.md``; the in-app copy stays provider-agnostic so it
              reads sensibly whether the backend is on Railway, Fly, or a
              local tunnel. */}
          <Text style={styles.configErrorHint}>
            Set EXPO_PUBLIC_API_BASE_URL at build time (see DEPLOYMENT.md for platform-specific
            instructions) so it is baked into the web bundle.
          </Text>
        </ScrollView>
      </SafeAreaView>
    </SafeAreaProvider>
  );
}

/**
 * BUG-FRONTEND-INFRA-021 — keep the status bar glyphs legible against the app's
 * own ground: the mode the app paints, not the one the system prefers (#3834).
 */
function ThemedStatusBar(): React.JSX.Element {
  const { mode } = useTheme();
  return <StatusBar barStyle={mode === 'dark' ? 'light-content' : 'dark-content'} />;
}

function AppShell(): React.JSX.Element {
  // Here rather than in App, which returns early on CONFIG_ERROR — a hook above
  // that branch would break the rules of hooks. The config-error screen is a
  // dead end anyway, so it has nothing to rotate.
  useLockPortraitUp();
  useHydrateProgramStore();
  // Once per signed-in session the server's anchor overrides the cached one (#3097).
  useProgramAnchorSync();
  const { mode } = useTheme();
  return (
    <NavigationContainer theme={navThemeFor(mode)} linking={linking}>
      <SafeAreaView style={styles.safeArea}>
        <ThemedStatusBar />
        <OfflineBanner />
        {/* The upload queue outlives the Seed screen (#3772), so it shows here. */}
        <UploadQueueIndicator />
        <RootNavigator />
      </SafeAreaView>
    </NavigationContainer>
  );
}

export default function App(): React.JSX.Element {
  if (CONFIG_ERROR) {
    return <ConfigErrorScreen message={CONFIG_ERROR} />;
  }
  return (
    <ErrorBoundary>
      <ThemeProvider>
        <SafeAreaProvider>
          <NetworkStatusProvider>
            <AuthProvider>
              <ApiKeyProvider>
                <ToastProvider>
                  <AppShell />
                </ToastProvider>
              </ApiKeyProvider>
            </AuthProvider>
          </NetworkStatusProvider>
        </SafeAreaProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

const styles = StyleSheet.create({
  safeArea: {
    flex: 1,
    backgroundColor: colors.background.card,
  },
  loading: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
  },
  configError: {
    padding: SPACING.xl,
    paddingTop: SPACING.xxl + SPACING.lg,
  },
  configErrorHeading: {
    fontSize: 20,
    fontWeight: '700',
    color: colors.danger,
    marginBottom: SPACING.md,
  },
  configErrorMessage: {
    fontSize: 16,
    color: colors.text.primary,
    marginBottom: SPACING.lg,
  },
  configErrorHint: {
    fontSize: 14,
    color: colors.text.secondary,
  },
});
