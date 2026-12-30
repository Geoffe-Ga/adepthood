import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { NavigationContainer, createNavigationContainerRef } from '@react-navigation/native';
import { act, fireEvent, render } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

import { linking } from '../linking';
import {
  PRACTICE_LINK_INVALID_BODY,
  PRACTICE_LINK_INVALID_BODY_PRACTICE_OFF,
  PRACTICE_LINK_INVALID_CTA_PRACTICE_OFF,
  PRACTICE_LINK_INVALID_TITLE,
} from '../PracticeDetailRoute';
import RootStack, { type RootStackParamList } from '../RootStack';

import { useDepthPreferencesStore } from '@/store/useDepthPreferencesStore';

/**
 * RootStack registers the operator inbox as a real route.
 *
 * Every screen is replaced by a named placeholder, so what is under test is the
 * navigator's route table rather than any screen: navigating to
 * ``AdminFeedback`` must land on the inbox screen module, and a route that was
 * dropped from the stack (while its param type stayed) is an error here rather
 * than a Settings row that opens nothing.
 */

function mockPlaceholder(name: string): () => React.JSX.Element {
  return () => <Text testID={`screen-${name}`}>{name}</Text>;
}

jest.mock('../BottomTabs', () => ({ __esModule: true, default: mockPlaceholder('Tabs') }));
jest.mock('@/features/AdminFeedback/AdminFeedbackScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('AdminFeedback'),
}));
jest.mock('@/features/Journal/JournalEntryScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Journal/JournalPhotographScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Journal/NotificationCenterScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('JournalNotifications'),
}));
jest.mock('@/features/Journal/VoiceDraftsShelfScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Practice/screens/CreatePracticeWizard', () => ({
  CreatePracticeWizard: mockPlaceholder('x'),
}));
jest.mock('@/features/Practice/screens/PracticeCatalogScreen', () => ({
  PracticeCatalogScreen: mockPlaceholder('x'),
}));
jest.mock('@/features/Practice/screens/PracticeDetailScreen', () => ({
  PracticeDetailScreen: mockPlaceholder('PracticeDetail'),
}));
jest.mock('@/features/Practice/screens/SharePreviewScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Seed/SeedCorpusScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Settings/ApiKeySettingsScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Settings/CorpusConsentScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Settings/DeleteAccountScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Settings/ExportDataScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Settings/PrivateVaultActivationScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Settings/SettingsHubScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Settings/SupportCareScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Settings/TimezoneSettingsScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));
jest.mock('@/features/Settings/VaultSettingsScreen', () => ({
  __esModule: true,
  default: mockPlaceholder('x'),
}));

describe('RootStack', () => {
  afterEach(() => useDepthPreferencesStore.getState().reset());

  it('routes AdminFeedback to the operator inbox screen', async () => {
    const ref = createNavigationContainerRef<RootStackParamList>();
    const screen = render(
      <NavigationContainer ref={ref}>
        <RootStack />
      </NavigationContainer>,
    );
    expect(screen.getByTestId('screen-Tabs')).toBeTruthy();

    await act(async () => {
      ref.navigate('AdminFeedback');
    });

    expect(screen.getByTestId('screen-AdminFeedback')).toBeTruthy();
    expect(ref.getCurrentRoute()?.name).toBe('AdminFeedback');
  });

  it('routes JournalNotifications to the Notification Center screen (#3142)', async () => {
    const ref = createNavigationContainerRef<RootStackParamList>();
    const screen = render(
      <NavigationContainer ref={ref}>
        <RootStack />
      </NavigationContainer>,
    );

    await act(async () => {
      ref.navigate('JournalNotifications');
    });

    expect(screen.getByTestId('screen-JournalNotifications')).toBeTruthy();
    expect(ref.getCurrentRoute()?.name).toBe('JournalNotifications');
  });

  describe('opened on a practice details address (#3570)', () => {
    const openAddress = (path: string) => {
      const ref = createNavigationContainerRef<RootStackParamList>();
      const initialState = linking.getStateFromPath?.(path, linking.config);
      const screen = render(
        <NavigationContainer ref={ref} initialState={initialState}>
          <RootStack />
        </NavigationContainer>,
      );
      return { ref, screen };
    };

    it('shows the details, and Back returns to the tabs', async () => {
      const { ref, screen } = openAddress('practices/42');
      expect(screen.getByTestId('screen-PracticeDetail')).toBeTruthy();
      expect(ref.getCurrentRoute()?.params).toMatchObject({ practiceId: 42 });

      await act(async () => {
        ref.goBack();
      });
      expect(ref.getCurrentRoute()?.name).toBe('Tabs');
    });

    it.each(['practices', 'practices/abc'])(
      'says %s opens no practice and offers the Practice tab',
      async (path) => {
        const { ref, screen } = openAddress(path);
        expect(screen.queryByTestId('screen-PracticeDetail')).toBeNull();
        expect(screen.getByText(PRACTICE_LINK_INVALID_TITLE)).toBeTruthy();

        await act(async () => {
          fireEvent.press(screen.getByTestId('practice-link-invalid-cta'));
        });
        expect(ref.getCurrentRoute()?.name).toBe('Tabs');
        expect(ref.getCurrentRoute()?.params).toMatchObject({ screen: 'Practice' });
      },
    );

    it('names no Practice tab to somebody who turned Practice off (#3073)', async () => {
      useDepthPreferencesStore.setState({ enable_practices: false });
      const { ref, screen } = openAddress('practices/abc');
      expect(screen.getByText(PRACTICE_LINK_INVALID_TITLE)).toBeTruthy();
      expect(screen.getByText(PRACTICE_LINK_INVALID_BODY_PRACTICE_OFF)).toBeTruthy();
      expect(screen.queryByText(PRACTICE_LINK_INVALID_BODY)).toBeNull();

      await act(async () => {
        fireEvent.press(
          screen.getByRole('button', { name: PRACTICE_LINK_INVALID_CTA_PRACTICE_OFF }),
        );
      });
      expect(ref.getCurrentRoute()?.name).toBe('Tabs');
      expect(ref.getCurrentRoute()?.params).toBeUndefined();
    });
  });
});
