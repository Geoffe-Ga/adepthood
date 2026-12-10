/* eslint-env jest */
/**
 * #3374, carried into the habit triage (#3953): the mounted Return surface
 * (real ``useMettaReturn`` + real ``HabitTriageCard``) keeps the post-start
 * triage open, choices intact, across a same-account token renewal, and still
 * closes it on a genuine session teardown. Whether it is asked is the server's
 * word, so a later session of the same account asks again until it is answered.
 */
import { jest, beforeEach, it, expect } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import type { ApiHabitWithGoals, MettaReturnState, ReturnArc } from '@/api';
import type * as UserScope from '@/storage/userScope';

let mockOwner: number | null = 1;
let mockEpoch = 1;
let mockToken: string | null = 'account-1';
const mockState = jest.fn<(..._args: unknown[]) => Promise<MettaReturnState>>();
const mockStart = jest.fn<(..._args: unknown[]) => Promise<ReturnArc>>();
const mockTriage = jest.fn<(..._args: unknown[]) => Promise<MettaReturnState>>();
const mockDeferTriage = jest.fn<(..._args: unknown[]) => Promise<MettaReturnState>>();
const mockListAll = jest.fn<() => Promise<ApiHabitWithGoals[]>>();

jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: () => undefined }),
}));
jest.mock('@/context/AuthContext', () => ({ useAuth: () => ({ token: mockToken }) }));
jest.mock('@/utils/token', () => ({
  decodeJwtPayload: (token: string) =>
    token.startsWith('account-') ? { sub: token.slice('account-'.length).split(':')[0] } : null,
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
jest.mock('@/storage/returnOfferStorage', () => ({
  loadReturnOfferDismissed: async () => false,
  saveReturnOfferDismissed: async () => undefined,
}));
jest.mock('@/api', () => ({
  mettaReturn: {
    state: (...args: unknown[]) => mockState(...args),
    start: (...args: unknown[]) => mockStart(...args),
    triage: (...args: unknown[]) => mockTriage(...args),
    deferTriage: (...args: unknown[]) => mockDeferTriage(...args),
  },
  habits: { listAll: () => mockListAll() },
}));
jest.mock('../contractionSignal', () => ({ useContractionSignalActive: () => true }));

const ReturnStack = require('../ReturnStack').default;

const ARC: ReturnArc = {
  started_at: '2026-10-14T00:00:00Z',
  paused: false,
  week: 1,
  focus: 'self',
  complete: false,
  triage: 'pending',
};

const OFFER: MettaReturnState = {
  eligible: true,
  weeks: [],
  arc: null,
  offer_episode: 'episode-A',
  offer_dismissed: false,
  released_habits: [],
};

function habit(id: number, name: string): ApiHabitWithGoals {
  return {
    id,
    name,
    icon: '📓',
    start_date: '2026-01-01',
    energy_cost: 1,
    energy_return: 2,
    milestone_notifications: false,
    stage: 'aptitude',
    streak: 3,
    revealed: true,
    goals: [],
  };
}

beforeEach(() => {
  mockOwner = 1;
  mockEpoch = 1;
  mockToken = 'account-1';
  mockState.mockReset().mockResolvedValue(OFFER);
  mockStart.mockReset().mockResolvedValue(ARC);
  mockTriage.mockReset().mockResolvedValue({ ...OFFER, arc: { ...ARC, triage: 'answered' } });
  mockDeferTriage.mockReset().mockResolvedValue({ ...OFFER, arc: { ...ARC, triage: 'deferred' } });
  mockListAll.mockReset().mockResolvedValue([habit(1, 'Morning pages'), habit(2, 'Evening walk')]);
});

async function renderMidChoice() {
  const view = render(<ReturnStack />);
  await waitFor(() => expect(view.getByTestId('return-offer-accept')).toBeTruthy());
  mockState.mockResolvedValue({ ...OFFER, arc: ARC });
  await act(async () => fireEvent.press(view.getByTestId('return-offer-accept')));
  await waitFor(() => expect(view.getByTestId('return-triage-2-lock')).toBeTruthy());
  fireEvent.press(view.getByTestId('return-triage-2-lock'));
  return view;
}

it('keeps the triage and its in-progress choices across a same-account renewal', async () => {
  const view = await renderMidChoice();
  mockToken = 'account-1:renewed';
  view.rerender(<ReturnStack />);
  await waitFor(() => expect(mockState).toHaveBeenCalledWith('account-1:renewed'));
  expect(view.getByTestId('return-triage-card')).toBeTruthy();
  expect(view.getByTestId('return-triage-2-lock').props.accessibilityState).toEqual({
    selected: true,
  });
  await act(async () => fireEvent.press(view.getByTestId('return-triage-done')));
  expect(mockTriage).toHaveBeenCalledWith(
    { lock: [2], letGo: [], rescore: [] },
    'account-1:renewed',
  );
  await waitFor(() => expect(view.getByTestId('return-arc-card')).toBeTruthy());
  expect(view.queryByTestId('return-triage-card')).toBeNull();
});

it('lets the person set it aside after a same-account renewal', async () => {
  const view = await renderMidChoice();
  mockToken = 'account-1:renewed';
  view.rerender(<ReturnStack />);
  await waitFor(() => expect(mockState).toHaveBeenCalledWith('account-1:renewed'));
  await act(async () => fireEvent.press(view.getByTestId('return-triage-defer')));
  expect(view.getByTestId('return-arc-card')).toBeTruthy();
  expect(mockDeferTriage).toHaveBeenCalledWith('account-1:renewed');
  expect(mockTriage).not.toHaveBeenCalled();
});

it('closes the triage on a session teardown and asks again in the next session', async () => {
  const view = await renderMidChoice();
  mockToken = null;
  mockOwner = null;
  mockEpoch += 1;
  view.rerender(<ReturnStack />);
  expect(view.queryByTestId('return-triage-card')).toBeNull();
  mockToken = 'account-1:next-session';
  mockOwner = 1;
  mockEpoch += 1;
  view.rerender(<ReturnStack />);
  await waitFor(() => expect(view.getByTestId('return-triage-card')).toBeTruthy());
  // A fresh card: the half-made choice of the torn-down session is not carried.
  await waitFor(() =>
    expect(view.getByTestId('return-triage-2-keep').props.accessibilityState).toEqual({
      selected: true,
    }),
  );
  expect(mockTriage).not.toHaveBeenCalled();
});
