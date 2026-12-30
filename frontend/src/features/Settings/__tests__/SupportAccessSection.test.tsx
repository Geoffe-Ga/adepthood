/* global describe, test, expect, beforeEach, jest */
import { fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import { standingGrant } from '../supportAccess';
import {
  SUPPORT_APPROVE,
  SUPPORT_DECLINE,
  SUPPORT_FAILED,
  SUPPORT_INCIDENT_OPEN,
  SUPPORT_OFFER,
  SUPPORT_REQUESTED,
  SUPPORT_STOP,
  SUPPORT_UNAVAILABLE,
  SUPPORT_WHAT_IT_IS,
} from '../supportAccessCopy';
import SupportAccessSection from '../SupportAccessSection';

import { vault, type OperatorGrant } from '@/api';

/**
 * "Support access" (#3887): the owner gives support a time-boxed look, answers
 * an operator's request with one tap, and stops an open grant.
 */

jest.mock('@/config', () => ({ API_BASE_URL: 'http://test' }));

jest.mock('@/api', () => {
  const actual = jest.requireActual('@/api');
  return {
    ...actual,
    vault: {
      operatorGrants: jest.fn(),
      giveSupportAccess: jest.fn(),
      approveOperatorGrant: jest.fn(),
      declineOperatorGrant: jest.fn(),
      stopOperatorGrant: jest.fn(),
    },
  };
});

const mocked = vault as jest.Mocked<typeof vault>;
const HOUR_MS = 3_600_000;
const NOTE = 'You asked us to find your March entries.';

function inHours(hours: number): string {
  return new Date(Date.now() + hours * HOUR_MS).toISOString();
}

const PENDING: OperatorGrant = {
  grant_id: `g_${'a'.repeat(32)}`,
  state: 'pending',
  reason: 'owner_data_recovery',
  reason_label: 'You asked to recover your writing',
  owner_initiated: false,
  note: NOTE,
  hours: 2,
  requested_at: inHours(0),
  opens_at: inHours(24),
  opened_at: null,
  ends_at: null,
  closed_at: null,
};
const OPEN: OperatorGrant = {
  ...PENDING,
  state: 'open',
  opened_at: inHours(0),
  ends_at: inHours(2),
};

beforeEach(() => {
  jest.clearAllMocks();
});

describe('standingGrant', () => {
  test('a pending or an unexpired open grant stands; an expired or final one does not', () => {
    const now = Date.now();
    expect(standingGrant([PENDING], now)).toBe(PENDING);
    expect(standingGrant([OPEN], now)).toBe(OPEN);
    expect(standingGrant([{ ...OPEN, ends_at: inHours(-1) }], now)).toBeNull();
    expect(standingGrant([{ ...OPEN, state: 'revoked' }], now)).toBeNull();
  });
});

describe('SupportAccessSection', () => {
  test('describes the section without promising a safeguard that has not shipped (#3890)', async () => {
    mocked.operatorGrants.mockResolvedValue([]);
    const { findByText } = render(<SupportAccessSection />);

    expect(await findByText(SUPPORT_WHAT_IT_IS)).toBeTruthy();
    expect(SUPPORT_WHAT_IT_IS).toBe(
      'Here you can let Adepthood support look at your Corpus for a time you choose, and answer any request they make. Everything support reads while they can look is listed in Who has read your Corpus.',
    );
  });

  test('offers 2, 8 or 24 hours when nothing stands, and opens the one chosen', async () => {
    mocked.operatorGrants.mockResolvedValue([]);
    mocked.giveSupportAccess.mockResolvedValue({ ...OPEN, owner_initiated: true, note: null });
    const { findByText, getByTestId, findByTestId } = render(<SupportAccessSection />);

    expect(await findByText(SUPPORT_OFFER)).toBeTruthy();
    fireEvent.press(getByTestId('support-access-give-8'));

    await findByTestId('support-access-open');
    expect(mocked.giveSupportAccess).toHaveBeenCalledWith(8);
  });

  test("shows an operator's request with its reason and note verbatim, and declines in one tap", async () => {
    mocked.operatorGrants.mockResolvedValue([PENDING]);
    mocked.declineOperatorGrant.mockResolvedValue({ ...PENDING, state: 'declined' });
    const { findByText, getByText, getByTestId, findByTestId } = render(<SupportAccessSection />);

    expect(await findByText(SUPPORT_REQUESTED)).toBeTruthy();
    expect(getByText('You asked to recover your writing')).toBeTruthy();
    expect(getByTestId('support-access-note').props.children).toContain(NOTE);
    expect(getByText(SUPPORT_APPROVE)).toBeTruthy();
    fireEvent.press(getByText(SUPPORT_DECLINE));

    await findByTestId('support-access-offer');
    expect(mocked.declineOperatorGrant).toHaveBeenCalledWith();
  });

  test('lets a pending request open now', async () => {
    mocked.operatorGrants.mockResolvedValue([PENDING]);
    mocked.approveOperatorGrant.mockResolvedValue(OPEN);
    const { findByText, findByTestId } = render(<SupportAccessSection />);

    fireEvent.press(await findByText(SUPPORT_APPROVE));

    await findByTestId('support-access-open');
    expect(mocked.approveOperatorGrant).toHaveBeenCalledWith();
  });

  test('stops an open grant now', async () => {
    mocked.operatorGrants.mockResolvedValue([OPEN]);
    mocked.stopOperatorGrant.mockResolvedValue({ ...OPEN, state: 'revoked' });
    const { findByText, findByTestId } = render(<SupportAccessSection />);

    fireEvent.press(await findByText(SUPPORT_STOP));

    await findByTestId('support-access-offer');
    expect(mocked.stopOperatorGrant).toHaveBeenCalledWith(OPEN.grant_id);
  });

  test('says a security incident plainly', async () => {
    mocked.operatorGrants.mockResolvedValue([{ ...OPEN, reason: 'security_incident' }]);
    const { findByText } = render(<SupportAccessSection />);

    expect(await findByText(SUPPORT_INCIDENT_OPEN)).toBeTruthy();
  });

  test('says when a step did not land, and keeps what is on screen', async () => {
    mocked.operatorGrants.mockResolvedValue([OPEN]);
    mocked.stopOperatorGrant.mockRejectedValue(new Error('offline'));
    const { findByText, findByTestId, getByTestId } = render(<SupportAccessSection />);

    fireEvent.press(await findByText(SUPPORT_STOP));

    expect(await findByText(SUPPORT_FAILED)).toBeTruthy();
    expect(getByTestId('support-access-open')).toBeTruthy();
    await findByTestId('support-access-failed');
  });

  test('says it could not check when the list could not be read', async () => {
    mocked.operatorGrants.mockRejectedValue(new Error('offline'));
    const { findByText } = render(<SupportAccessSection />);

    await waitFor(async () => expect(await findByText(SUPPORT_UNAVAILABLE)).toBeTruthy());
  });
});
