/* global describe, test, expect, beforeEach, jest */
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import SupportAccessNotice from '../SupportAccessNotice';

import { vault, type OperatorGrant } from '@/api';
import {
  SUPPORT_NOTICE_OPEN,
  SUPPORT_NOTICE_OPEN_SETTINGS,
  SUPPORT_NOTICE_PENDING,
} from '@/features/Settings/supportAccessCopy';

/**
 * The notification centre's word on support access (#3887): said while a
 * request waits or a grant is open, with one door to the place to decide, and
 * nothing at all otherwise.
 */

const mockNavigate = jest.fn();

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

jest.mock('@/api', () => {
  const actual = jest.requireActual('@/api');
  return { ...actual, vault: { operatorGrants: jest.fn() } };
});

const mockGrants = vault.operatorGrants as jest.MockedFunction<typeof vault.operatorGrants>;
const HOUR_MS = 3_600_000;

const PENDING: OperatorGrant = {
  grant_id: `g_${'b'.repeat(32)}`,
  state: 'pending',
  reason: 'owner_requested_support',
  reason_label: 'You asked for help',
  owner_initiated: false,
  note: 'About the sync you reported.',
  hours: 2,
  requested_at: new Date().toISOString(),
  opens_at: new Date(Date.now() + 24 * HOUR_MS).toISOString(),
  opened_at: null,
  ends_at: null,
  closed_at: null,
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('SupportAccessNotice', () => {
  test('says a request waits, with its reason, and opens the place to decide', async () => {
    mockGrants.mockResolvedValue([PENDING]);
    const { findByText, getByText } = render(<SupportAccessNotice />);

    expect(await findByText(SUPPORT_NOTICE_PENDING)).toBeTruthy();
    expect(getByText('You asked for help')).toBeTruthy();
    fireEvent.press(getByText(SUPPORT_NOTICE_OPEN_SETTINGS));
    expect(mockNavigate).toHaveBeenCalledWith('VaultSettings');
  });

  test('says when a grant is open now', async () => {
    mockGrants.mockResolvedValue([
      {
        ...PENDING,
        state: 'open',
        opened_at: new Date().toISOString(),
        ends_at: new Date(Date.now() + HOUR_MS).toISOString(),
      },
    ]);
    const { findByText } = render(<SupportAccessNotice />);

    expect(await findByText(SUPPORT_NOTICE_OPEN)).toBeTruthy();
  });

  test('renders nothing when no grant stands, or the list cannot be read', async () => {
    mockGrants.mockResolvedValueOnce([{ ...PENDING, state: 'declined' }]);
    const quiet = render(<SupportAccessNotice />);
    await waitFor(() => expect(mockGrants).toHaveBeenCalled());
    expect(quiet.queryByTestId('support-access-notice')).toBeNull();
    quiet.unmount();

    mockGrants.mockRejectedValueOnce(new Error('offline'));
    const failed = render(<SupportAccessNotice />);
    await waitFor(() => expect(mockGrants).toHaveBeenCalledTimes(2));
    expect(failed.queryByTestId('support-access-notice')).toBeNull();
  });
});
