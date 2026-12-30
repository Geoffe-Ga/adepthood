/* eslint-env jest */
import { jest, beforeEach, describe, it, expect } from '@jest/globals';
import { act, fireEvent, render } from '@testing-library/react-native';
import React from 'react';
import type * as ReactNative from 'react-native';

const mockDismissOffer = jest.fn();
const mockStart = jest.fn();
const mockPause = jest.fn();
const mockResume = jest.fn();
const mockLeave = jest.fn();
const mockAnswerTriage = jest.fn();
const mockDeferTriage = jest.fn();
const mockRecommit = jest.fn();
const mockRecordSit = jest.fn();
const mockRelaunch = jest.fn<() => Promise<void>>();
let mockMettaReturn: {
  eligible: boolean;
  weeks: ReturnWeek[];
  arc: ReturnArc | null;
  satToday?: boolean;
  offerVisible: boolean;
  triageVisible?: boolean;
  triagePending?: boolean;
  triageError?: string | null;
  releasedHabits: ReleasedHabit[];
};
const mockNavigate = jest.fn();
jest.mock('@react-navigation/native', () => ({
  useNavigation: () => ({ navigate: mockNavigate }),
}));

let mockPracticesRing = true;
jest.mock('@/features/Depth/depthRings', () => ({
  useRingEnabled: (ring: string) => (ring === 'practices' ? mockPracticesRing : true),
}));

jest.mock('../useMettaReturn', () => ({
  useMettaReturn: () => ({
    ...mockMettaReturn,
    dismissOffer: mockDismissOffer,
    start: mockStart,
    pause: mockPause,
    resume: mockResume,
    leave: mockLeave,
    answerTriage: mockAnswerTriage,
    deferTriage: mockDeferTriage,
    recommit: mockRecommit,
    recordSit: mockRecordSit,
    relaunch: mockRelaunch,
  }),
}));

// The triage card reads the habit list itself; its own suite covers that. Here
// a stand-in proves only the wiring: which answer reaches the hook, and when.
jest.mock('../HabitTriageCard', () => {
  const { Text, TouchableOpacity, View } = jest.requireActual<typeof ReactNative>('react-native');
  return {
    __esModule: true,
    default: (props: {
      pending: boolean;
      error: string | null;
      onAnswer: (_answer: unknown) => void;
      onDefer: () => void;
    }) => (
      <View testID="return-triage-card">
        <Text testID="return-triage-state">{`${String(props.pending)}:${String(props.error)}`}</Text>
        <TouchableOpacity
          testID="return-triage-done"
          onPress={() => props.onAnswer({ lock: [1], letGo: [], rescore: [] })}
        />
        <TouchableOpacity testID="return-triage-defer" onPress={props.onDefer} />
      </View>
    ),
  };
});

import { RETURN_RELAUNCH_ERROR } from '../returnCopy';
import ReturnStack from '../ReturnStack';

import type { ReleasedHabit, ReturnArc, ReturnWeek } from '@/api';

const makeWeek = (weekNumber: number): ReturnWeek => ({
  week_number: weekNumber,
  focus: 'self',
  title: `Toward yourself, week ${weekNumber}`,
  framing: 'Begin where you already are.',
});

const makeArc = (weekNumber: number, complete = false, paused = false): ReturnArc => ({
  started_at: '2026-06-24T00:00:00Z',
  paused,
  week: weekNumber,
  focus: 'self',
  complete,
});

const makeResting = (habitId: number, name: string): ReleasedHabit => ({
  habit_id: habitId,
  name,
  icon: '🕯️',
  recommitted: false,
});

beforeEach(() => {
  mockDismissOffer.mockClear();
  mockStart.mockClear();
  mockPause.mockClear();
  mockResume.mockClear();
  mockLeave.mockClear();
  mockAnswerTriage.mockClear();
  mockDeferTriage.mockClear();
  mockRecommit.mockClear();
  mockRelaunch.mockReset();
  mockMettaReturn = {
    eligible: false,
    weeks: [],
    arc: null,
    offerVisible: false,
    triageVisible: false,
    releasedHabits: [],
  };
});

describe('ReturnStack', () => {
  it('renders nothing with no active arc and no visible offer', () => {
    const { toJSON } = render(<ReturnStack />);
    expect(toJSON()).toBeNull();
  });

  it('shows the completion card, not the arc card, when the arc is complete', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(5)],
      arc: makeArc(5, true),
      offerVisible: false,
      releasedHabits: [],
    };
    const { getByTestId, queryByTestId } = render(<ReturnStack />);
    expect(getByTestId('return-completion-card')).toBeTruthy();
    expect(queryByTestId('return-arc-card')).toBeNull();
    fireEvent.press(getByTestId('return-completion-leave'));
    expect(mockLeave).toHaveBeenCalledTimes(1);
  });

  it('shows the arc card, not the completion card, when the arc is active and not complete', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(2)],
      arc: makeArc(2),
      offerVisible: false,
      releasedHabits: [],
    };
    const { getByTestId, queryByTestId } = render(<ReturnStack />);
    expect(getByTestId('return-arc-card')).toBeTruthy();
    expect(queryByTestId('return-completion-card')).toBeNull();
  });

  it("marks today's sit done on the arc card when the hook says it is (#3951)", () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: makeArc(1),
      satToday: true,
      offerVisible: false,
      releasedHabits: [],
    };
    const { getByTestId } = render(<ReturnStack />);
    expect(getByTestId('return-arc-sat-today')).toBeTruthy();
  });

  it("opens today's sit on the Practice tab, where the week's practice plays (#3973)", () => {
    mockNavigate.mockClear();
    mockPracticesRing = true;
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: makeArc(1),
      offerVisible: false,
      releasedHabits: [],
    };
    const { getByTestId } = render(<ReturnStack />);
    fireEvent.press(getByTestId('return-arc-begin-session'));
    expect(mockNavigate).toHaveBeenCalledWith('Tabs', { screen: 'Practice' });
  });

  it('offers no sit while the practices ring, and so the Practice tab, is declined (#3973)', () => {
    mockPracticesRing = false;
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: makeArc(1),
      offerVisible: false,
      releasedHabits: [],
    };
    const { queryByTestId, getByTestId } = render(<ReturnStack />);
    expect(queryByTestId('return-arc-begin-session')).toBeNull();
    expect(getByTestId('return-arc-pause')).toBeTruthy();
    mockPracticesRing = true;
  });

  it('leaves the arc card unmarked on a day not yet sat (#3951)', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: makeArc(1),
      satToday: false,
      offerVisible: false,
      releasedHabits: [],
    };
    const { queryByTestId } = render(<ReturnStack />);
    expect(queryByTestId('return-arc-sat-today')).toBeNull();
  });

  it('pauses the active arc when the pause action is pressed', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(2)],
      arc: makeArc(2),
      offerVisible: false,
      releasedHabits: [],
    };
    const { getByTestId } = render(<ReturnStack />);
    fireEvent.press(getByTestId('return-arc-pause'));
    expect(mockPause).toHaveBeenCalledTimes(1);
  });

  it('resumes a paused arc when the resume action is pressed', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(2)],
      arc: makeArc(2, false, true),
      offerVisible: false,
      releasedHabits: [],
    };
    const { getByTestId } = render(<ReturnStack />);
    fireEvent.press(getByTestId('return-arc-resume'));
    expect(mockResume).toHaveBeenCalledTimes(1);
  });

  it('leaves the active arc when the leave action is pressed', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(2)],
      arc: makeArc(2),
      offerVisible: false,
      releasedHabits: [],
    };
    const { getByTestId } = render(<ReturnStack />);
    fireEvent.press(getByTestId('return-arc-leave'));
    expect(mockLeave).toHaveBeenCalledTimes(1);
  });

  it('shows the offer card when there is no arc and the offer is visible', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: null,
      offerVisible: true,
      releasedHabits: [],
    };
    const { getByTestId } = render(<ReturnStack />);
    expect(getByTestId('return-offer-card')).toBeTruthy();
  });

  it('starts the arc when the offer is accepted', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: null,
      offerVisible: true,
      releasedHabits: [],
    };
    const { getByTestId } = render(<ReturnStack />);
    fireEvent.press(getByTestId('return-offer-accept'));
    expect(mockStart).toHaveBeenCalledTimes(1);
  });

  it('dismisses the offer when it is declined', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: null,
      offerVisible: true,
      releasedHabits: [],
    };
    const { getByTestId } = render(<ReturnStack />);
    fireEvent.press(getByTestId('return-offer-dismiss'));
    expect(mockDismissOffer).toHaveBeenCalledTimes(1);
  });

  it('offers the habit triage above the arc card while the hook asks it (#3953)', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: makeArc(1),
      offerVisible: false,
      triageVisible: true,
      triagePending: true,
      triageError: 'not saved',
      releasedHabits: [],
    };
    const { getByTestId, toJSON } = render(<ReturnStack />);
    expect(getByTestId('return-triage-card')).toBeTruthy();
    // A declinable invitation never takes the arc away: the sit stays one tap off (#3949).
    expect(getByTestId('return-arc-card')).toBeTruthy();
    const tree = JSON.stringify(toJSON());
    expect(tree.indexOf('return-triage-card')).toBeLessThan(tree.indexOf('return-arc-card'));
    expect(getByTestId('return-triage-state').props.children).toBe('true:not saved');
  });

  it('hands the triage answer and the not-now to the hook', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: makeArc(1),
      offerVisible: false,
      triageVisible: true,
      releasedHabits: [],
    };
    const { getByTestId } = render(<ReturnStack />);
    fireEvent.press(getByTestId('return-triage-done'));
    fireEvent.press(getByTestId('return-triage-defer'));
    expect(mockAnswerTriage).toHaveBeenCalledWith({ lock: [1], letGo: [], rescore: [] });
    expect(mockDeferTriage).toHaveBeenCalledTimes(1);
  });

  it('shows the arc card, not the triage, once the hook stops asking', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: makeArc(1),
      offerVisible: false,
      triageVisible: false,
      releasedHabits: [],
    };
    const { getByTestId, queryByTestId } = render(<ReturnStack />);
    expect(getByTestId('return-arc-card')).toBeTruthy();
    expect(queryByTestId('return-triage-card')).toBeNull();
  });

  it('offers a resting habit back when no arc is running', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: null,
      offerVisible: false,
      releasedHabits: [makeResting(7, 'Morning pages')],
    };
    const { getByTestId } = render(<ReturnStack />);
    expect(getByTestId('return-resting-card')).toBeTruthy();
  });

  it('recommits the habit when its take-it-up-again row is pressed with no arc running', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: null,
      offerVisible: false,
      releasedHabits: [makeResting(7, 'Morning pages')],
    };
    const { getByTestId } = render(<ReturnStack />);
    fireEvent.press(getByTestId('return-recommit-7'));
    expect(mockRecommit).toHaveBeenCalledWith([7]);
  });

  it('renders nothing when every released habit has already been taken up again', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: null,
      offerVisible: false,
      releasedHabits: [{ ...makeResting(7, 'Morning pages'), recommitted: true }],
    };
    const { toJSON, queryByTestId } = render(<ReturnStack />);
    expect(queryByTestId('return-resting-card')).toBeNull();
    expect(toJSON()).toBeNull();
  });

  it('shows the resting card alongside the offer rather than being displaced by it', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(1)],
      arc: null,
      offerVisible: true,
      releasedHabits: [makeResting(7, 'Morning pages')],
    };
    const { getByTestId } = render(<ReturnStack />);
    expect(getByTestId('return-offer-card')).toBeTruthy();
    expect(getByTestId('return-resting-card')).toBeTruthy();
  });

  it('does not show the resting card while an arc is still running', () => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(2)],
      arc: makeArc(2),
      offerVisible: false,
      releasedHabits: [makeResting(7, 'Morning pages')],
    };
    const { queryByTestId, getByTestId } = render(<ReturnStack />);
    expect(queryByTestId('return-resting-card')).toBeNull();
    expect(getByTestId('return-arc-card')).toBeTruthy();
  });
});

describe('ReturnStack — begin again at Beige (#3952)', () => {
  beforeEach(() => {
    mockMettaReturn = {
      eligible: true,
      weeks: [makeWeek(5)],
      arc: makeArc(5, true),
      offerVisible: false,
      releasedHabits: [],
    };
  });

  it('asks first: pressing Begin again opens the confirm and relaunches nothing', () => {
    const { getByTestId, queryByTestId } = render(<ReturnStack />);
    expect(queryByTestId('return-relaunch-confirm-card')).toBeNull();
    fireEvent.press(getByTestId('return-completion-relaunch'));
    expect(getByTestId('return-relaunch-confirm-card')).toBeTruthy();
    expect(mockRelaunch).not.toHaveBeenCalled();
  });

  it('the cancel closes the confirm with nothing sent', () => {
    const { getByTestId, queryByTestId } = render(<ReturnStack />);
    fireEvent.press(getByTestId('return-completion-relaunch'));
    fireEvent.press(getByTestId('return-relaunch-confirm-cancel'));
    expect(queryByTestId('return-relaunch-confirm-card')).toBeNull();
    expect(mockRelaunch).not.toHaveBeenCalled();
  });

  it('the confirm relaunches once, holding the confirm while it is on its way', async () => {
    let finish: () => void = () => undefined;
    mockRelaunch.mockReturnValue(
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
    );
    const { getByTestId } = render(<ReturnStack />);
    fireEvent.press(getByTestId('return-completion-relaunch'));
    fireEvent.press(getByTestId('return-relaunch-confirm-accept'));
    expect(getByTestId('return-relaunch-confirm-accept').props.accessibilityState).toEqual({
      disabled: true,
    });
    fireEvent.press(getByTestId('return-relaunch-confirm-accept'));
    expect(mockRelaunch).toHaveBeenCalledTimes(1);
    await act(async () => {
      finish();
    });
  });

  it('a failed relaunch keeps the confirm open, says nothing changed, and lets it be tried again', async () => {
    mockRelaunch.mockRejectedValueOnce(new Error('network'));
    const { getByTestId, findByTestId } = render(<ReturnStack />);
    fireEvent.press(getByTestId('return-completion-relaunch'));
    fireEvent.press(getByTestId('return-relaunch-confirm-accept'));

    const error = await findByTestId('return-relaunch-confirm-error');
    expect(error.props.children).toBe(RETURN_RELAUNCH_ERROR);
    expect(getByTestId('return-relaunch-confirm-accept').props.accessibilityState).toEqual({
      disabled: false,
    });

    mockRelaunch.mockResolvedValueOnce(undefined);
    await act(async () => {
      fireEvent.press(getByTestId('return-relaunch-confirm-accept'));
    });
    expect(mockRelaunch).toHaveBeenCalledTimes(2);
  });

  it('closing the confirm clears a stale error', async () => {
    mockRelaunch.mockRejectedValueOnce(new Error('network'));
    const { getByTestId, findByTestId, queryByTestId } = render(<ReturnStack />);
    fireEvent.press(getByTestId('return-completion-relaunch'));
    fireEvent.press(getByTestId('return-relaunch-confirm-accept'));
    await findByTestId('return-relaunch-confirm-error');
    fireEvent.press(getByTestId('return-relaunch-confirm-cancel'));
    fireEvent.press(getByTestId('return-completion-relaunch'));
    expect(queryByTestId('return-relaunch-confirm-error')).toBeNull();
  });
});
