/**
 * Account-epoch guards on the end-of-session offer's answered gate (#3329): the
 * mount-time "already answered?" read and the settle write never land under an
 * account other than the one they started under, across A to B to A as well. The
 * whole workflow restarts with the account too (#3319): one writer's decline or
 * half-made placement is not the next writer's.
 */
import { afterEach, beforeEach, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render } from '@testing-library/react-native';
import React from 'react';

import WritingSessionOffer from '../WritingSessionOffer';

import { uiFlags } from '@/api';
import { habitManager } from '@/features/Habits/services/habitManager';
import { setActiveUser } from '@/storage/userScope';
import { loadWritingOfferAnswered, saveWritingOfferAnswered } from '@/storage/writingOfferStorage';
import { useHabitStore } from '@/store/useHabitStore';
import { useWritingHabitLinkStore } from '@/store/useWritingHabitLinkStore';

/** Account 1's credential: the habit picker saves only for the session's own account. */
const mockToken = 'e30.eyJzdWIiOiIxIiwiZXhwIjo0MDAwMDAwMDAwfQ.sig';

jest.mock('@/context/AuthContext', () => ({
  useAuth: () => ({
    userTimezone: 'America/Los_Angeles',
    token: mockToken,
    authStatus: 'authenticated',
  }),
}));

jest.mock('@/api', () => ({
  uiFlags: {
    get: jest.fn(() => Promise.reject(new Error('not configured'))),
    update: jest.fn(() => Promise.reject(new Error('not configured'))),
  },
}));

jest.mock('@/features/Habits/services/habitManager', () => ({
  habitManager: {
    insertHabitAtWithId: jest.fn(() => Promise.resolve({ kept: true, habitId: null })),
    loadHabits: jest.fn(() => Promise.resolve(undefined)),
  },
}));

jest.mock('@/storage/writingOfferStorage', () => ({
  loadWritingOfferAnswered: jest.fn(() => Promise.resolve(false)),
  saveWritingOfferAnswered: jest.fn(() => Promise.resolve(undefined)),
}));

jest.mock('../keepAsPractice', () => ({
  planKeepAsPractice: jest.fn(() =>
    Promise.resolve({ practiceId: 41, displaces: null, waitingAt: null }),
  ),
  keepAsPractice: jest.fn(() => Promise.resolve({ kept: true, sessionLogged: true })),
}));

const loadAnswered = loadWritingOfferAnswered as jest.Mock;
const saveAnswered = saveWritingOfferAnswered as jest.Mock;
const OFFER = 'save-as-habit-accept';
const DECLINE = 'save-as-habit-decline';
const insertHabit = habitManager.insertHabitAtWithId as jest.Mock;

const RESULT = {
  plannedMinutes: 20,
  elapsedMs: 20 * 60 * 1000,
  elapsedMinutes: 20,
  reachedFullDuration: true,
};

/** An answered-flag read the test settles by hand. */
function heldAnswered(): (_answered: boolean) => void {
  let settle: (_answered: boolean) => void = () => undefined;
  loadAnswered.mockImplementationOnce(
    () =>
      new Promise<boolean>((resolve) => {
        settle = resolve;
      }),
  );
  return (answered) => settle(answered);
}

async function flush(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  loadAnswered.mockImplementation(() => Promise.resolve(false));
  useHabitStore.setState({ habits: [], loading: false, error: null });
  useWritingHabitLinkStore.getState().reset();
  setActiveUser(1);
});
afterEach(() => {
  setActiveUser(null);
});

it('makes the offer for the same account once its read lands', async () => {
  const settle = heldAnswered();
  const view = render(<WritingSessionOffer result={RESULT} />);
  expect(view.queryByTestId(OFFER)).toBeNull();
  await act(async () => {
    settle(false);
  });
  expect(await view.findByTestId(OFFER)).toBeTruthy();
});

it('withdraws A’s offer at render time when B arrives, before B’s read lands', async () => {
  const view = render(<WritingSessionOffer result={RESULT} />);
  await flush();
  expect(view.getByTestId(OFFER)).toBeTruthy();
  heldAnswered();
  act(() => setActiveUser(2));
  expect(view.queryByTestId(OFFER)).toBeNull();
});

it('ignores A’s late read after A to B', async () => {
  const settleA = heldAnswered();
  loadAnswered.mockImplementationOnce(() => Promise.resolve(true));
  const view = render(<WritingSessionOffer result={RESULT} />);
  act(() => setActiveUser(2));
  await flush();
  await act(async () => {
    settleA(false);
    await Promise.resolve();
  });
  expect(view.queryByTestId(OFFER)).toBeNull();
});

it('ignores A’s late read after A to B to A, keeping the fresh A answer', async () => {
  const settleA = heldAnswered();
  loadAnswered.mockImplementationOnce(() => Promise.resolve(true));
  const view = render(<WritingSessionOffer result={RESULT} />);
  act(() => {
    setActiveUser(2);
    setActiveUser(1);
  });
  await flush();
  expect(loadAnswered).toHaveBeenCalledTimes(2);
  await act(async () => {
    settleA(false);
    await Promise.resolve();
  });
  expect(view.queryByTestId(OFFER)).toBeNull();
});

it('settles the offer for the same account when the writer declines it', async () => {
  const view = render(<WritingSessionOffer result={RESULT} />);
  await flush();
  fireEvent.press(view.getByTestId(DECLINE));
  expect(saveAnswered).toHaveBeenCalledWith(true);
});

it('refuses a decline pressed from a stale render after the account changed', async () => {
  const view = render(<WritingSessionOffer result={RESULT} />);
  await flush();
  const staleDecline = view.UNSAFE_getByProps({ testID: DECLINE }).props.onPress as () => void;
  act(() => setActiveUser(2));
  await flush();
  act(() => staleDecline());
  expect(saveAnswered).not.toHaveBeenCalled();
});

it('lands nothing after unmount', async () => {
  const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
  const settle = heldAnswered();
  const view = render(<WritingSessionOffer result={RESULT} />);
  view.unmount();
  await act(async () => {
    settle(false);
    await Promise.resolve();
  });
  expect(consoleError).not.toHaveBeenCalled();
  consoleError.mockRestore();
});

it('makes B a fresh offer after A declined in the same mount (#3319)', async () => {
  const view = render(<WritingSessionOffer result={RESULT} />);
  await flush();
  fireEvent.press(view.getByTestId(DECLINE));
  expect(view.queryByTestId(OFFER)).toBeNull();

  act(() => setActiveUser(2));
  await flush();

  expect(view.getByTestId(OFFER)).toBeTruthy();
  expect(saveAnswered).toHaveBeenCalledTimes(1);
});

it('keeps B’s own stored answer after A was mid-offer (#3319)', async () => {
  const view = render(<WritingSessionOffer result={RESULT} />);
  await flush();
  loadAnswered.mockImplementation(() => Promise.resolve(true));

  act(() => setActiveUser(2));
  await flush();

  expect(view.queryByTestId(OFFER)).toBeNull();
});

/** Take the offer up as a new habit and press Save, leaving the write out. */
async function saveNewHabit(view: ReturnType<typeof render>) {
  let land = (_outcome: { kept: boolean; habitId: number | null }): void => undefined;
  insertHabit.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        land = resolve as typeof land;
      }),
  );
  fireEvent.press(view.getByTestId(OFFER));
  fireEvent.press(await view.findByTestId('writing-habit-new'));
  fireEvent.press(await view.findByTestId('writing-habit-goals-save'));
  fireEvent.press(await view.findByTestId('save-as-habit-confirm'));
  expect(insertHabit).toHaveBeenCalledTimes(1);
  return (outcome: { kept: boolean; habitId: number | null }) => land(outcome);
}

it.each([
  { path: 'A to B', owners: [2] },
  { path: 'A to B to A', owners: [2, 1] },
])('leaves the fresh offer alone when A’s save lands after $path (#3319)', async ({ owners }) => {
  const view = render(<WritingSessionOffer result={RESULT} />);
  await flush();
  const land = await saveNewHabit(view);

  act(() => {
    for (const owner of owners) setActiveUser(owner);
  });
  await flush();
  expect(view.getByTestId(OFFER)).toBeTruthy();
  await act(async () => {
    land({ kept: true, habitId: 9 });
    await Promise.resolve();
  });

  expect(view.getByTestId(OFFER)).toBeTruthy();
  expect(view.queryByTestId('save-as-habit-saved')).toBeNull();
  expect(saveAnswered).not.toHaveBeenCalled();
  expect(uiFlags.update).not.toHaveBeenCalled();
});

it('settles and links the save when the same account stays (#3319)', async () => {
  const view = render(<WritingSessionOffer result={RESULT} />);
  await flush();
  const land = await saveNewHabit(view);
  await act(async () => {
    land({ kept: true, habitId: 9 });
    await Promise.resolve();
  });

  expect(await view.findByTestId('save-as-habit-saved')).toBeTruthy();
  expect(saveAnswered).toHaveBeenCalledWith(true);
  expect(uiFlags.update).toHaveBeenCalledTimes(1);
});
