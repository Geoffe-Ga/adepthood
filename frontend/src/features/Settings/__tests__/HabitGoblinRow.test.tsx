/* eslint-env jest */
/**
 * Settings › Account › Habit Goblin (#4186): offered under a linked Workshop
 * account where the server says so, off until somebody turns it on, and gone
 * with the link.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

import { ApiError, setTokenGetter, type WorkshopLinkStatus } from '@/api';
import {
  HABIT_GOBLIN_DESCRIPTION,
  HABIT_GOBLIN_LABEL,
  HABIT_GOBLIN_ON_STATUS,
  HABIT_GOBLIN_STILL_OFF,
  HABIT_GOBLIN_STILL_ON,
  WORKSHOP_LINK_DESCRIPTION,
  WORKSHOP_LINKED_DESCRIPTION,
  WORKSHOP_UNLINK_BODY,
  WORKSHOP_UNLINK_BODY_HABITS,
} from '@/features/Settings/workshopLinkCopy';
import WorkshopLinkRow from '@/features/Settings/WorkshopLinkRow';
import { setActiveUser } from '@/storage/userScope';

const mockRead = jest.fn<() => Promise<WorkshopLinkStatus>>();
const mockLink = jest.fn<() => Promise<void>>();
const mockUnlink = jest.fn<() => Promise<void>>();
const mockSetHabits = jest.fn<(_allowed: boolean, _token?: string) => Promise<void>>();
jest.mock('@/api', () => ({
  ...jest.requireActual<Record<string, unknown>>('@/api'),
  workshopLink: {
    read: () => mockRead(),
    link: () => mockLink(),
    unlink: () => mockUnlink(),
    allowHabits: (token?: string) => mockSetHabits(true, token),
    stopHabits: (token?: string) => mockSetHabits(false, token),
  },
}));
jest.mock('expo-auth-session', () => ({
  makeRedirectUri: () => 'https://app.example/workshop-link',
  useAuthRequest: () => [
    { codeVerifier: 'secret', redirectUri: 'https://app.example/workshop-link' },
    null,
    () => Promise.resolve({ type: 'success', params: { code: 'one-time' } }),
  ],
}));

const WORKSHOP_ROW = 'settings-row-workshop';
const ROW = 'settings-row-habit-goblin';
const SWITCH = `${ROW}-switch`;
const ERROR = 'habit-goblin-error';
const LINK_ERROR = 'workshop-link-error';
const DIALOG = 'workshop-unlink-confirm';
const token = `eyJhbGciOiJIUzI1NiJ9.${Buffer.from(
  JSON.stringify({ sub: '1', exp: 4102444800 }),
).toString('base64url')}.signature`;

function linked(allowed: boolean): WorkshopLinkStatus {
  return {
    available: true,
    linked: true,
    sign_in: { authorization_endpoint: 'https://workshop.example/authorize', client_id: 'c' },
    habits: { available: true, allowed },
  };
}

type Screen = ReturnType<typeof render>;

async function open(): Promise<Screen> {
  const screen = render(<WorkshopLinkRow />);
  await screen.findByTestId(SWITCH);
  return screen;
}

async function flip(screen: Screen, next: boolean): Promise<void> {
  await act(async () => {
    fireEvent(screen.getByTestId(SWITCH), 'valueChange', next);
  });
}

async function press(screen: Screen, testID: string): Promise<void> {
  await act(async () => {
    fireEvent.press(screen.getByTestId(testID));
  });
}

function isOn(screen: Screen): boolean {
  return screen.getByTestId(SWITCH).props.value as boolean;
}

/** Hold the next write open until told how it ended. */
function holdWrite(): { land: () => void; fail: (_why: Error) => void } {
  let land: () => void = () => undefined;
  let fail: (_why: Error) => void = () => undefined;
  mockSetHabits.mockReturnValueOnce(
    new Promise((resolve, reject) => {
      land = resolve;
      fail = reject;
    }),
  );
  return { land: () => land(), fail: (why) => fail(why) };
}

beforeEach(() => {
  [mockRead, mockLink, mockUnlink, mockSetHabits].forEach((mock) => mock.mockReset());
  setActiveUser(1);
  setTokenGetter(() => token);
  mockRead.mockResolvedValue(linked(false));
  mockLink.mockResolvedValue(undefined);
  mockUnlink.mockResolvedValue(undefined);
  mockSetHabits.mockResolvedValue(undefined);
});

afterEach(() => {
  setActiveUser(null);
  setTokenGetter(null);
});

describe('whether the switch is there', () => {
  it.each<[string, WorkshopLinkStatus]>([
    ['nothing is linked', { ...linked(false), linked: false }],
    [
      'the server does not offer it',
      { ...linked(false), habits: { available: false, allowed: false } },
    ],
    ['the server is from before it', { ...linked(false), habits: undefined }],
  ])('is absent when %s', async (_why, status) => {
    mockRead.mockResolvedValue(status);
    const screen = render(<WorkshopLinkRow />);
    expect(await screen.findByTestId(WORKSHOP_ROW)).toBeTruthy();
    expect(screen.queryByTestId(ROW)).toBeNull();
  });

  it('is off, says what turning it on allows, and claims nothing is on', async () => {
    const screen = await open();
    expect(isOn(screen)).toBe(false);
    expect(screen.getByText(HABIT_GOBLIN_LABEL)).toBeTruthy();
    expect(screen.getByText(HABIT_GOBLIN_DESCRIPTION)).toBeTruthy();
    expect(screen.queryByText(HABIT_GOBLIN_ON_STATUS)).toBeNull();
  });

  it('has a name, a role and a state for a screen reader', async () => {
    const screen = await open();
    const off = screen.getByRole('switch', { name: HABIT_GOBLIN_LABEL, checked: false });
    expect(off.props.accessibilityHint).toBe(HABIT_GOBLIN_DESCRIPTION);
    await flip(screen, true);
    expect(screen.getByRole('switch', { name: HABIT_GOBLIN_LABEL, checked: true })).toBeTruthy();
  });
});

describe('changing it', () => {
  it('turns on at once, for whoever pressed', async () => {
    const write = holdWrite();
    const screen = await open();
    await flip(screen, true);
    expect(isOn(screen)).toBe(true);
    expect(screen.getByText(HABIT_GOBLIN_ON_STATUS)).toBeTruthy();
    expect(mockSetHabits).toHaveBeenCalledWith(true, token);
    await act(async () => write.land());
    expect(isOn(screen)).toBe(true);
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });

  it('turns off without a question', async () => {
    mockRead.mockResolvedValue(linked(true));
    const screen = await open();
    await flip(screen, false);
    expect(mockSetHabits).toHaveBeenCalledWith(false, token);
    expect(isOn(screen)).toBe(false);
    expect(screen.queryByText(HABIT_GOBLIN_ON_STATUS)).toBeNull();
  });

  it('ignores a second tap while the first is on its way, and takes the next one', async () => {
    const write = holdWrite();
    const screen = await open();
    await flip(screen, true);
    await flip(screen, false);
    expect(mockSetHabits).toHaveBeenCalledTimes(1);
    expect(isOn(screen)).toBe(true);
    await act(async () => write.land());
    await flip(screen, false);
    expect(mockSetHabits).toHaveBeenLastCalledWith(false, token);
  });

  it('changes nothing when nobody is signed in', async () => {
    const screen = await open();
    setTokenGetter(() => null);
    await flip(screen, true);
    expect(mockSetHabits).not.toHaveBeenCalled();
    expect(isOn(screen)).toBe(false);
  });
});

describe('when a change does not go through', () => {
  it.each([
    [true, HABIT_GOBLIN_STILL_OFF],
    [false, HABIT_GOBLIN_STILL_ON],
  ])('asked for %s, it goes back and says so in one line', async (next, words) => {
    mockRead.mockResolvedValue(linked(!next));
    mockSetHabits.mockRejectedValueOnce(new Error('no'));
    const screen = await open();
    await flip(screen, next);
    expect(isOn(screen)).toBe(!next);
    expect(screen.getByTestId(ERROR)).toHaveTextContent(words);
    await flip(screen, next);
    expect(isOn(screen)).toBe(next);
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });

  it('announces the line from a live region that was already there', async () => {
    const screen = await open();
    const region = screen.getByTestId(`${ERROR}-region`);
    expect(region.props.accessibilityLiveRegion).toBe('polite');
    mockSetHabits.mockRejectedValueOnce(new Error('no'));
    await flip(screen, true);
    expect(screen.getByTestId(`${ERROR}-region`)).toHaveTextContent(HABIT_GOBLIN_STILL_OFF);
  });

  it('believes the server when the change had gone through and only its answer was lost', async () => {
    const screen = await open();
    mockSetHabits.mockRejectedValueOnce(new Error('lost'));
    mockRead.mockResolvedValue(linked(true));
    await flip(screen, true);
    await waitFor(() => expect(isOn(screen)).toBe(true));
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });

  it('a late reading never undoes a newer change', async () => {
    const screen = await open();
    let answer: (_status: WorkshopLinkStatus) => void = () => undefined;
    mockRead.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    mockSetHabits.mockRejectedValueOnce(new Error('no'));
    await flip(screen, true);
    await flip(screen, true);
    await act(async () => answer(linked(false)));
    expect(isOn(screen)).toBe(true);
  });

  it('a link removed elsewhere is shown as removed, in words under its row', async () => {
    mockSetHabits.mockRejectedValue(new ApiError(409, 'workshop_account_not_linked'));
    const screen = await open();
    await flip(screen, true);
    expect(screen.queryByTestId(ROW)).toBeNull();
    expect(screen.getByText(WORKSHOP_LINK_DESCRIPTION)).toBeTruthy();
    expect(screen.getByTestId(LINK_ERROR)).toHaveTextContent(/no longer linked/u);
  });
});

describe('with the link', () => {
  it('unlinking says Habit Goblin stops too, but only while it is on', async () => {
    const screen = await open();
    await press(screen, WORKSHOP_ROW);
    expect(screen.getByText(WORKSHOP_UNLINK_BODY)).toBeTruthy();
    await press(screen, `${DIALOG}-cancel`);
    await flip(screen, true);
    await press(screen, WORKSHOP_ROW);
    expect(screen.getByText(WORKSHOP_UNLINK_BODY_HABITS)).toBeTruthy();
    expect(WORKSHOP_UNLINK_BODY_HABITS).toContain('Habit Goblin stops');
  });

  it('goes when the account is unlinked, and is off when it is linked again', async () => {
    mockRead.mockResolvedValue(linked(true));
    const screen = await open();
    await press(screen, WORKSHOP_ROW);
    await press(screen, `${DIALOG}-accept`);
    expect(screen.queryByTestId(ROW)).toBeNull();
    await press(screen, WORKSHOP_ROW);
    expect(screen.getByText(WORKSHOP_LINKED_DESCRIPTION)).toBeTruthy();
    expect(isOn(screen)).toBe(false);
  });

  it('a change that fails after unlinking does not bring its answer back', async () => {
    mockRead.mockResolvedValue(linked(true));
    const write = holdWrite();
    const screen = await open();
    await flip(screen, false);
    await press(screen, WORKSHOP_ROW);
    await press(screen, `${DIALOG}-accept`);
    await press(screen, WORKSHOP_ROW);
    await act(async () => write.fail(new Error('no')));
    expect(isOn(screen)).toBe(false);
    expect(screen.queryByTestId(ERROR)).toBeNull();
  });
});
