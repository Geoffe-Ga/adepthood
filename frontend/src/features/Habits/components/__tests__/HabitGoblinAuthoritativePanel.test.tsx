import { beforeEach, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

import { HabitGoblinAuthoritativePanel } from '../HabitGoblinAuthoritativePanel';

import { habitGoblin } from '@/api';
import { useNetworkStatus } from '@/context/NetworkStatusContext';
import { drainHabitGoblinQueue } from '@/features/Habits/services/habitGoblinOfflineQueue';
import { publishHabitGoblinQueueChange } from '@/storage/habitGoblinQueueEvents';
import { enqueueHabitGoblinMutation } from '@/storage/habitGoblinQueueStorage';
import { beginActiveUserTransition, setActiveUser } from '@/storage/userScope';

jest.mock('@/api', () => ({
  habitGoblin: {
    listHabits: jest.fn(),
    transitionHabit: jest.fn(),
  },
}));
jest.mock('@/context/NetworkStatusContext', () => ({ useNetworkStatus: jest.fn() }));
jest.mock('@/features/Habits/services/habitGoblinOfflineQueue', () => ({
  drainHabitGoblinQueue: jest.fn(),
}));
jest.mock('@/storage/habitGoblinQueueStorage', () => ({
  enqueueHabitGoblinMutation: jest.fn(),
}));

const mockNetwork = jest.mocked(useNetworkStatus);
const mockList = jest.mocked(habitGoblin.listHabits);
const mockTransition = jest.mocked(habitGoblin.transitionHabit);
const mockEnqueue = jest.mocked(enqueueHabitGoblinMutation);
const mockDrain = jest.mocked(drainHabitGoblinQueue);

beforeEach(() => {
  jest.clearAllMocks();
  // Clearing keeps replies queued with ``Once``: a test that fails before using
  // its own would hand them to the next one.
  mockList.mockReset();
  setActiveUser(1);
  mockNetwork.mockReturnValue({ isOnline: true });
  mockList.mockResolvedValue([{ id: 'habit-1', name: 'Morning walk', state: 'active' }]);
  mockEnqueue.mockResolvedValue({
    kind: 'create_event',
    habit_id: 'habit-1',
    payload: {},
    operation_id: 'operation-1',
    queued_at: '2026-12-11T12:29:00Z',
  });
  mockDrain.mockResolvedValue({ sent: 1, remaining: 0 });
});

it('clears the departing owner immediately and rejects their late authoritative response', async () => {
  let resolveDeparting!: (_value: { id: string; name: string; state: 'active' }[]) => void;
  mockList
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveDeparting = resolve;
        }),
    )
    .mockResolvedValueOnce([{ id: 'habit-2', name: 'Incoming walk', state: 'active' }]);
  render(<HabitGoblinAuthoritativePanel />);
  await waitFor(() => expect(mockList).toHaveBeenCalledTimes(1));

  act(() => beginActiveUserTransition());
  expect(screen.queryByTestId('habit-goblin-authoritative-panel')).toBeNull();

  act(() => setActiveUser(2));
  expect(await screen.findByText('Incoming walk')).toBeTruthy();

  await act(async () =>
    resolveDeparting([{ id: 'habit-1', name: 'Departing walk', state: 'active' }]),
  );
  expect(screen.getByText('Incoming walk')).toBeTruthy();
  expect(screen.queryByText('Departing walk')).toBeNull();
});

it('queues completion for the exact authoritative record and drains while online', async () => {
  render(<HabitGoblinAuthoritativePanel />);

  fireEvent.press(await screen.findByLabelText('Mark Morning walk done'));

  await waitFor(() =>
    expect(mockEnqueue).toHaveBeenCalledWith({
      kind: 'create_event',
      habit_id: 'habit-1',
      payload: {
        kind: 'completion',
        occurred_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      },
    }),
  );
  expect(mockDrain).toHaveBeenCalledTimes(1);
});

it('keeps every authoritative action in a wrapping narrow-screen tray', async () => {
  render(<HabitGoblinAuthoritativePanel />);

  const tray = await screen.findByTestId('habit-goblin-actions-habit-1');
  expect(StyleSheet.flatten(tray.props.style)).toEqual(
    expect.objectContaining({ flexDirection: 'row', flexWrap: 'wrap' }),
  );
  const actions = within(tray);
  expect(actions.getByLabelText('Mark Morning walk done')).toBeTruthy();
  expect(actions.getByLabelText('Pause Morning walk')).toBeTruthy();
  expect(actions.getByLabelText('Archive Morning walk')).toBeTruthy();
  expect(actions.getByLabelText('Add reminder for Morning walk')).toBeTruthy();
  expect(actions.getByLabelText('Review Morning walk')).toBeTruthy();
});

it('refreshes after replay and ignores an older authoritative read', async () => {
  let resolveInitial!: (_value: { id: string; name: string; state: 'active' }[]) => void;
  let resolveReplay!: (_value: { id: string; name: string; state: 'paused' }[]) => void;
  mockList
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveInitial = resolve;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveReplay = resolve;
        }),
    );
  render(<HabitGoblinAuthoritativePanel />);
  await waitFor(() => expect(mockList).toHaveBeenCalledTimes(1));

  act(() => publishHabitGoblinQueueChange({ reason: 'replay', authoritativeChanged: true }));
  await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
  await act(async () => resolveReplay([{ id: 'habit-1', name: 'Morning walk', state: 'paused' }]));
  expect(await screen.findByLabelText('Resume Morning walk')).toBeTruthy();

  await act(async () => resolveInitial([{ id: 'habit-1', name: 'Morning walk', state: 'active' }]));
  expect(screen.getByLabelText('Resume Morning walk')).toBeTruthy();
  expect(screen.queryByLabelText('Pause Morning walk')).toBeNull();
});

it('queues a labeled reminder for the exact authoritative record', async () => {
  render(<HabitGoblinAuthoritativePanel />);

  fireEvent.press(await screen.findByLabelText('Add reminder for Morning walk'));
  fireEvent.changeText(screen.getByLabelText('Reminder time for Morning walk'), '07:30');
  fireEvent.changeText(
    screen.getByLabelText('Reminder timezone for Morning walk'),
    'America/Los_Angeles',
  );
  fireEvent.press(screen.getByLabelText('Save reminder for Morning walk'));

  await waitFor(() =>
    expect(mockEnqueue).toHaveBeenCalledWith({
      kind: 'create_reminder',
      habit_id: 'habit-1',
      payload: { local_time: '07:30:00', timezone: 'America/Los_Angeles' },
    }),
  );
  expect(mockDrain).toHaveBeenCalledTimes(1);
});

it('shows useful reminder validation without queueing malformed schedules', async () => {
  render(<HabitGoblinAuthoritativePanel />);

  fireEvent.press(await screen.findByLabelText('Add reminder for Morning walk'));
  fireEvent.changeText(screen.getByLabelText('Reminder time for Morning walk'), '7:30');
  fireEvent.press(screen.getByLabelText('Save reminder for Morning walk'));

  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Use a 24-hour time like 07:30 and enter an IANA timezone.',
  );
  expect(mockEnqueue).not.toHaveBeenCalled();
});

it('queues a privacy-safe structured review with an explicit owner decision', async () => {
  render(<HabitGoblinAuthoritativePanel />);

  fireEvent.press(await screen.findByLabelText('Review Morning walk'));
  fireEvent.press(screen.getByLabelText('Energy felt steady'));
  fireEvent.press(screen.getByLabelText('Friction felt manageable'));
  fireEvent.press(screen.getByLabelText('Decision pause'));
  fireEvent.press(screen.getByLabelText('Save review for Morning walk'));

  await waitFor(() =>
    expect(mockEnqueue).toHaveBeenCalledWith({
      kind: 'create_review',
      habit_id: 'habit-1',
      payload: {
        energy_answer: 'steady',
        friction_answer: 'manageable',
        decision: 'pause',
        reviewed_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
      },
    }),
  );
  expect(mockDrain).toHaveBeenCalledTimes(1);
  expect(screen.queryByLabelText(/reflection/i)).toBeNull();
});

it('transitions the exact authoritative record selected in the UI', async () => {
  mockTransition.mockResolvedValue({
    changed: true,
    habit: { id: 'habit-1', name: 'Morning walk', state: 'paused' },
  });
  render(<HabitGoblinAuthoritativePanel />);

  fireEvent.press(await screen.findByLabelText('Pause Morning walk'));

  await waitFor(() =>
    expect(mockTransition).toHaveBeenCalledWith(
      'habit-1',
      'pause',
      expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
    ),
  );
  expect(await screen.findByText('paused')).toBeTruthy();
  expect(screen.getByLabelText('Resume Morning walk')).toBeTruthy();
});

it('does not let an older list response undo a confirmed lifecycle transition', async () => {
  let resolveRefresh!: (_value: { id: string; name: string; state: 'active' }[]) => void;
  mockList
    .mockResolvedValueOnce([{ id: 'habit-1', name: 'Morning walk', state: 'active' }])
    .mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveRefresh = resolve;
        }),
    );
  mockTransition.mockResolvedValue({
    changed: true,
    habit: { id: 'habit-1', name: 'Morning walk', state: 'paused' },
  });
  render(<HabitGoblinAuthoritativePanel />);

  // Refresh is drawn at once but stays disabled until the first read lands, so
  // wait for that read's habit: a press before it does nothing.
  const pause = await screen.findByLabelText('Pause Morning walk');
  fireEvent.press(screen.getByLabelText('Refresh authoritative habits'));
  await waitFor(() => expect(mockList).toHaveBeenCalledTimes(2));
  fireEvent.press(pause);
  expect(await screen.findByLabelText('Resume Morning walk')).toBeTruthy();

  await act(async () => resolveRefresh([{ id: 'habit-1', name: 'Morning walk', state: 'active' }]));
  expect(screen.getByLabelText('Resume Morning walk')).toBeTruthy();
  expect(screen.queryByLabelText('Pause Morning walk')).toBeNull();
});

it('keeps non-idempotent lifecycle controls online-only', async () => {
  mockNetwork.mockReturnValue({ isOnline: false });
  render(<HabitGoblinAuthoritativePanel />);

  expect(await screen.findByText('Lifecycle controls are available online only.')).toBeTruthy();
  expect(mockList).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Refresh authoritative habits').props.accessibilityState).toEqual({
    disabled: true,
  });
});

it('stays absent when the optional Habit Goblin integration is not configured', async () => {
  mockList.mockRejectedValue({ status: 503, detail: 'habit_goblin_unavailable' });
  render(<HabitGoblinAuthoritativePanel />);

  await waitFor(() => expect(screen.queryByTestId('habit-goblin-authoritative-panel')).toBeNull());
  expect(screen.queryByText('Authoritative habits are unavailable right now.')).toBeNull();
});

it('still reports a configured Habit Goblin outage', async () => {
  mockList.mockRejectedValue({ status: 502, detail: 'habit_goblin_unavailable' });
  render(<HabitGoblinAuthoritativePanel />);

  expect(await screen.findByText('Authoritative habits are unavailable right now.')).toBeTruthy();
  expect(screen.getByTestId('habit-goblin-authoritative-panel')).toBeTruthy();
});

it('ignores malformed upstream records instead of crashing the Habits screen', async () => {
  mockList.mockResolvedValue([
    { id: 'habit-1', name: 'Morning walk', state: 'active' },
    { id: 12, name: 'Invalid', state: 'active' },
  ]);
  render(<HabitGoblinAuthoritativePanel />);

  expect(await screen.findByText('Morning walk')).toBeTruthy();
  expect(screen.queryByText('Invalid')).toBeNull();
});
