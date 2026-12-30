/* eslint-env jest */
/**
 * The Journal's showcase (#3971): the greeting hero, or — while a Return is
 * running — the Return's own card on the same dark ground, greeting and all.
 */
import { jest, beforeEach, describe, it, expect } from '@jest/globals';
import { fireEvent, render } from '@testing-library/react-native';
import React from 'react';

import JournalShowcase from '../JournalShowcase';

import type { ReturnArc, ReturnWeek } from '@/api';
import type { UseMettaReturnOptions, UseMettaReturnResult } from '@/features/Return/useMettaReturn';

const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));

let mockRefreshKey = 0;
jest.mock('@/hooks/useFocusRefreshKey', () => ({
  useFocusRefreshKey: () => mockRefreshKey,
}));

let mockHabitsRing = true;
jest.mock('@/features/Depth/depthRings', () => ({
  useRingEnabled: (ring: string) => (ring === 'habits' ? mockHabitsRing : true),
}));

jest.mock('@/features/Practice/engine/adapters/audio', () => ({
  createExpoAudioAdapter: () => ({ play: () => undefined, dispose: () => undefined }),
}));

const mockPause = jest.fn(() => Promise.resolve());
const mockUseMettaReturn = jest.fn<(_options?: UseMettaReturnOptions) => UseMettaReturnResult>();
jest.mock('@/features/Return/useMettaReturn', () => ({
  useMettaReturn: (options?: UseMettaReturnOptions) => mockUseMettaReturn(options),
}));

const WEEKS: ReturnWeek[] = [
  { week_number: 1, focus: 'self', title: 'Coming home to steady ground', framing: 'One.' },
  { week_number: 2, focus: 'benefactor', title: 'Someone who has held you', framing: 'Two.' },
];

function arc(overrides: Partial<ReturnArc> = {}): ReturnArc {
  return {
    started_at: '2026-12-01T00:00:00Z',
    paused: false,
    week: 2,
    focus: 'benefactor',
    complete: false,
    ...overrides,
  };
}

const resolved = (): Promise<void> => Promise.resolve();

function metta(current: ReturnArc | null): UseMettaReturnResult {
  return {
    loaded: true,
    eligible: true,
    weeks: WEEKS,
    arc: current,
    satToday: false,
    offerVisible: false,
    offerDeclinable: false,
    triageVisible: false,
    triageDeferred: false,
    triagePending: false,
    triageError: null,
    releasedHabits: [],
    rescoreHabitIds: [],
    dismissOffer: resolved,
    start: resolved,
    pause: mockPause,
    resume: resolved,
    leave: resolved,
    recordSit: resolved,
    relaunch: resolved,
    answerTriage: () => Promise.resolve(true),
    deferTriage: resolved,
    settleRescore: resolved,
    recommit: resolved,
  };
}

beforeEach(() => {
  mockNavigate.mockClear();
  mockPause.mockClear();
  mockUseMettaReturn.mockReset();
  mockHabitsRing = true;
  mockRefreshKey = 0;
});

describe('JournalShowcase', () => {
  it('shows the greeting hero while no Return is running', () => {
    mockUseMettaReturn.mockReturnValue(metta(null));
    const { getByTestId, queryByTestId } = render(<JournalShowcase />);
    expect(getByTestId('journal-hero')).toBeTruthy();
    expect(queryByTestId('return-arc-card')).toBeNull();
  });

  it('becomes the Return card, greeting and all, while an arc is running', () => {
    mockUseMettaReturn.mockReturnValue(metta(arc()));
    const { getByTestId, queryByTestId, getByText, getByRole } = render(<JournalShowcase />);
    expect(queryByTestId('journal-hero')).toBeNull();
    expect(getByTestId('return-arc-card')).toBeTruthy();
    expect(getByRole('header')).toHaveTextContent(/^Good (morning|afternoon|evening)$/);
    expect(getByText('The Return · Week 2 of 5')).toBeTruthy();
    expect(getByText('Open the map')).toBeTruthy();
    expect(getByText('Someone who has held you')).toBeTruthy();
  });

  it("opens the map from the Return card's position line", () => {
    mockUseMettaReturn.mockReturnValue(metta(arc()));
    const { getByTestId } = render(<JournalShowcase />);
    fireEvent.press(getByTestId('return-arc-position'));
    expect(mockNavigate).toHaveBeenCalledWith('Map');
  });

  it("drives the arc through the Return's own actions", () => {
    mockUseMettaReturn.mockReturnValue(metta(arc()));
    const { getByTestId } = render(<JournalShowcase />);
    fireEvent.press(getByTestId('return-arc-pause'));
    expect(mockPause).toHaveBeenCalledTimes(1);
  });

  it('keeps the greeting hero once the arc has come full round', () => {
    mockUseMettaReturn.mockReturnValue(metta(arc({ week: 5, complete: true })));
    const { getByTestId, queryByTestId } = render(<JournalShowcase />);
    expect(getByTestId('journal-hero')).toBeTruthy();
    expect(queryByTestId('return-arc-card')).toBeNull();
  });

  it('re-reads the Return each time the Journal regains focus', () => {
    mockUseMettaReturn.mockReturnValue(metta(null));
    mockRefreshKey = 3;
    render(<JournalShowcase />);
    expect(mockUseMettaReturn).toHaveBeenCalledWith({ refreshKey: 3 });
  });

  it('never reads the Return while the habits ring is declined', () => {
    mockHabitsRing = false;
    const { getByTestId } = render(<JournalShowcase />);
    expect(getByTestId('journal-hero')).toBeTruthy();
    expect(mockUseMettaReturn).not.toHaveBeenCalled();
  });
});
