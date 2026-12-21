import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

/**
 * #4049: "Not now" on the entry's Return-offer card, tapped while the card's
 * own ``GET /metta-return`` is still in flight.
 *
 * The card is shown before that read lands (#3949), and the tap removes it, so
 * the decline cannot wait in the card. These tests drive the real
 * ``useMettaReturn`` with a held read and prove the pending decline is sent
 * exactly once, with the read's own episode, only if that read shows the offer
 * still live -- and never for an account that is no longer the one signed in.
 */
import ContractionReflectionNote from '../ContractionReflectionNote';

import type { ContractionReflection, MettaReturnState, ReturnArc } from '@/api';
import type * as SessionToken from '@/api/sessionToken';
import type * as UserScope from '@/storage/userScope';

let mockOwner: number | null = 1;
let mockEpoch = 1;
let mockAuthSession = 1;
let mockToken: string | null = 'account-1';
const mockState = jest.fn<(..._args: unknown[]) => Promise<MettaReturnState>>();
const mockDismiss = jest.fn<(..._args: unknown[]) => Promise<MettaReturnState>>();
const mockLoad = jest.fn<(..._args: unknown[]) => Promise<boolean>>();
const mockSave = jest.fn<(..._args: unknown[]) => Promise<void>>();

jest.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ token: mockToken, userTimezone: 'UTC' }),
}));
jest.mock('@/utils/token', () => ({
  decodeJwtPayload: (token: string) =>
    token.startsWith('account-') ? { sub: token.slice('account-'.length) } : null,
}));
jest.mock('@/storage/userScope', () => ({
  ...jest.requireActual<typeof UserScope>('@/storage/userScope'),
  getActiveUser: () => mockOwner,
  getActiveUserGeneration: () => mockEpoch,
}));
jest.mock('@/storage/useActiveUser', () => ({
  useActiveUser: () => mockOwner,
  useActiveUserGeneration: () => mockEpoch,
}));
jest.mock('@/api/sessionToken', () => ({
  ...jest.requireActual<typeof SessionToken>('@/api/sessionToken'),
  captureAuthScope: () => ({ owner: mockOwner, generation: mockEpoch, session: mockAuthSession }),
  getAuthSession: () => mockAuthSession,
}));
jest.mock('@/storage/returnOfferStorage', () => ({
  loadReturnOfferDismissed: (...args: unknown[]) => mockLoad(...args),
  saveReturnOfferDismissed: (...args: unknown[]) => mockSave(...args),
}));
jest.mock('@/api', () => ({
  mettaReturn: {
    state: (...args: unknown[]) => mockState(...args),
    dismissOffer: (...args: unknown[]) => mockDismiss(...args),
  },
}));
jest.mock('@/features/Return/contractionSignal', () => ({
  useContractionSignalActive: () => true,
}));

const EPISODE = 'opaque-episode-A';

const ARC: ReturnArc = {
  started_at: '2026-10-14T00:00:00Z',
  paused: false,
  week: 1,
  focus: 'self',
  complete: false,
  triage: 'pending',
};

const OFFER: ContractionReflection = {
  variant: 'return_offer',
  message: 'It has been a while since you tended this. A five-week Return is here if you want it.',
};

function liveState(overrides: Partial<MettaReturnState> = {}): MettaReturnState {
  return {
    eligible: true,
    weeks: [],
    arc: null,
    offer_episode: EPISODE,
    offer_dismissed: false,
    released_habits: [],
    ...overrides,
  };
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (_value: T) => void;
  reject: (_error: unknown) => void;
} {
  let resolve: (_value: T) => void = () => {};
  let reject: (_error: unknown) => void = () => {};
  const promise = new Promise<T>((done, fail) => {
    resolve = done;
    reject = fail;
  });
  return { promise, resolve, reject };
}

/** Mount the card on a held read and tap "Not now" before that read lands. */
async function declineBeforeTheReadLands(): Promise<ReturnType<typeof deferred<MettaReturnState>>> {
  const read = deferred<MettaReturnState>();
  mockState.mockReturnValueOnce(read.promise);
  const view = render(<ContractionReflectionNote contraction={OFFER} />);
  await waitFor(() => expect(mockState).toHaveBeenCalledWith('account-1'));
  fireEvent.press(view.getByTestId('contraction-dismiss'));
  expect(view.queryByTestId('contraction-reflection')).toBeNull();
  expect(mockDismiss).not.toHaveBeenCalled();
  return read;
}

/** Let every chained promise behind a landed read settle. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

beforeEach(() => {
  mockOwner = 1;
  mockEpoch = 1;
  mockAuthSession = 1;
  mockToken = 'account-1';
  mockState.mockReset().mockResolvedValue(liveState());
  mockDismiss.mockReset().mockResolvedValue(liveState({ offer_dismissed: true }));
  mockLoad.mockReset().mockResolvedValue(false);
  mockSave.mockReset().mockResolvedValue(undefined);
});

describe('ContractionReflectionNote — a "Not now" that beats the Return read (#4049)', () => {
  it('sends exactly one decline, with the read episode, once the read lands', async () => {
    const read = await declineBeforeTheReadLands();
    await act(async () => read.resolve(liveState()));
    await settle();
    expect(mockDismiss).toHaveBeenCalledTimes(1);
    expect(mockDismiss).toHaveBeenCalledWith({ expected_offer_episode: EPISODE }, 'account-1');
    expect(mockSave).toHaveBeenCalledWith({ userId: 1, episode: EPISODE }, true);
  });

  it('sends one decline even when this device already held an unconfirmed choice', async () => {
    mockLoad.mockResolvedValue(true);
    const read = await declineBeforeTheReadLands();
    await act(async () => read.resolve(liveState()));
    await settle();
    expect(mockDismiss).toHaveBeenCalledTimes(1);
  });

  it('sends nothing when the read shows the offer already declined', async () => {
    const read = await declineBeforeTheReadLands();
    await act(async () => read.resolve(liveState({ offer_dismissed: true })));
    await settle();
    expect(mockDismiss).not.toHaveBeenCalled();
  });

  it('sends nothing when the read shows an arc already running', async () => {
    const read = await declineBeforeTheReadLands();
    await act(async () => read.resolve(liveState({ arc: ARC })));
    await settle();
    expect(mockDismiss).not.toHaveBeenCalled();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('sends nothing when the read shows the person is not eligible', async () => {
    const read = await declineBeforeTheReadLands();
    await act(async () => read.resolve(liveState({ eligible: false })));
    await settle();
    expect(mockDismiss).not.toHaveBeenCalled();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it('sends nothing when the read fails', async () => {
    const read = await declineBeforeTheReadLands();
    await act(async () => read.reject(new Error('offline')));
    await settle();
    expect(mockDismiss).not.toHaveBeenCalled();
    expect(mockSave).not.toHaveBeenCalled();
  });

  it.each<[string, () => void]>([
    [
      'the owner signs out',
      () => {
        mockOwner = null;
        mockToken = null;
        mockEpoch += 1;
        mockAuthSession += 1;
      },
    ],
    [
      'the account switches',
      () => {
        mockOwner = 2;
        mockToken = 'account-2';
        mockEpoch += 1;
        mockAuthSession += 1;
      },
    ],
    [
      'the same owner begins a new auth session',
      () => {
        mockAuthSession += 1;
      },
    ],
  ])('sends nothing when %s before the read lands', async (_label, interrupt) => {
    const read = await declineBeforeTheReadLands();
    interrupt();
    await act(async () => read.resolve(liveState()));
    await settle();
    expect(mockDismiss).not.toHaveBeenCalled();
    expect(mockSave).not.toHaveBeenCalled();
  });
});
