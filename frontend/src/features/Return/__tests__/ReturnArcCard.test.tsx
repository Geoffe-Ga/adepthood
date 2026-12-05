/* eslint-env jest */
import { jest, describe, it, expect } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

const mockPressIn = jest.fn();
const mockPressOut = jest.fn();
jest.mock('@/hooks/usePressScale', () => ({
  usePressScale: () => ({ scale: 1, onPressIn: mockPressIn, onPressOut: mockPressOut }),
}));

import {
  METTA_SESSION_BEGIN,
  METTA_SESSION_SAT_TODAY,
  METTA_SESSION_SIT_TODAY,
  METTA_SESSION_SIT_AGAIN,
  METTA_SESSION_SIT_AGAIN_A11Y,
} from '../mettaSessionCopy';
import { METTA_SIT_MINUTES } from '../MettaSessionModal';
import ReturnArcCard, { RETURN_WEEK_COUNT } from '../ReturnArcCard';
import { returnHeroPosition } from '../returnCopy';

jest.mock('@/features/Practice/engine/adapters/audio', () => ({
  createExpoAudioAdapter: () => ({ play: () => undefined, dispose: () => undefined }),
}));

import type { ReturnArc, ReturnWeek } from '@/api';
import { showcase } from '@/design/tokens';

function week(overrides: Partial<ReturnWeek> = {}): ReturnWeek {
  return {
    week_number: 1,
    focus: 'self',
    title: 'Self',
    framing: 'Begin where you already are.',
    ...overrides,
  };
}

function fiveWeeks(): ReturnWeek[] {
  return [
    week({ week_number: 1, focus: 'self', title: 'Toward yourself', framing: 'Frame one.' }),
    week({
      week_number: 2,
      focus: 'benefactor',
      title: 'Toward a benefactor',
      framing: 'Frame two.',
    }),
    week({
      week_number: 3,
      focus: 'stranger',
      title: 'Toward a stranger',
      framing: 'Frame three.',
    }),
    week({
      week_number: 4,
      focus: 'antagonist',
      title: 'Toward a difficult person',
      framing: 'Frame four.',
    }),
    week({
      week_number: 5,
      focus: 'all_beings',
      title: 'Toward all beings',
      framing: 'Frame five.',
    }),
  ];
}

function arc(overrides: Partial<ReturnArc> = {}): ReturnArc {
  return {
    started_at: '2026-06-24T00:00:00Z',
    paused: false,
    week: 1,
    focus: 'self',
    complete: false,
    ...overrides,
  };
}

const noop = () => undefined;
const noSit = (): Promise<void> => Promise.resolve();

describe('ReturnArcCard', () => {
  it('week 1 renders the self focus title and framing', () => {
    const { getByText } = render(
      <ReturnArcCard
        weeks={fiveWeeks()}
        arc={arc({ week: 1, focus: 'self' })}
        onPause={noop}
        onResume={noop}
        onLeave={noop}
        onSit={noSit}
      />,
    );
    expect(getByText('Toward yourself')).toBeTruthy();
    expect(getByText('Frame one.')).toBeTruthy();
  });

  it('week 3 renders the stranger focus title and framing', () => {
    const { getByText } = render(
      <ReturnArcCard
        weeks={fiveWeeks()}
        arc={arc({ week: 3, focus: 'stranger' })}
        onPause={noop}
        onResume={noop}
        onLeave={noop}
        onSit={noSit}
      />,
    );
    expect(getByText('Toward a stranger')).toBeTruthy();
    expect(getByText('Frame three.')).toBeTruthy();
  });

  it('renders 5 week-indicator segments, filling up to the current week', () => {
    const { getByTestId } = render(
      <ReturnArcCard
        weeks={fiveWeeks()}
        arc={arc({ week: 3 })}
        onPause={noop}
        onResume={noop}
        onLeave={noop}
        onSit={noSit}
      />,
    );
    expect(RETURN_WEEK_COUNT).toBe(5);
    for (let i = 0; i < RETURN_WEEK_COUNT; i += 1) {
      expect(getByTestId(`return-week-segment-${i}`)).toBeTruthy();
    }
    // Filled segments are 0,1,2 for week 3 (0-indexed, 3 filled of 5).
    expect(getByTestId('return-week-segment-0').props.accessibilityLabel).toBe('completed week');
    expect(getByTestId('return-week-segment-1').props.accessibilityLabel).toBe('completed week');
    expect(getByTestId('return-week-segment-2').props.accessibilityLabel).toBe('completed week');
    expect(getByTestId('return-week-segment-3').props.accessibilityLabel).toBe('remaining week');
    expect(getByTestId('return-week-segment-4').props.accessibilityLabel).toBe('remaining week');
  });

  it('pause press calls onPause exactly once when not paused', () => {
    const onPause = jest.fn();
    const { getByTestId } = render(
      <ReturnArcCard
        weeks={fiveWeeks()}
        arc={arc({ paused: false })}
        onPause={onPause}
        onResume={noop}
        onLeave={noop}
        onSit={noSit}
      />,
    );
    fireEvent.press(getByTestId('return-arc-pause'));
    expect(onPause).toHaveBeenCalledTimes(1);
  });

  it('resume press calls onResume exactly once when paused', () => {
    const onResume = jest.fn();
    const { getByTestId } = render(
      <ReturnArcCard
        weeks={fiveWeeks()}
        arc={arc({ paused: true })}
        onPause={noop}
        onResume={onResume}
        onLeave={noop}
        onSit={noSit}
      />,
    );
    fireEvent.press(getByTestId('return-arc-resume'));
    expect(onResume).toHaveBeenCalledTimes(1);
  });

  it('leave press calls onLeave exactly once', () => {
    const onLeave = jest.fn();
    const { getByTestId } = render(
      <ReturnArcCard
        weeks={fiveWeeks()}
        arc={arc()}
        onPause={noop}
        onResume={noop}
        onLeave={onLeave}
        onSit={noSit}
      />,
    );
    fireEvent.press(getByTestId('return-arc-leave'));
    expect(onLeave).toHaveBeenCalledTimes(1);
  });

  it('leave affordance has accessibilityRole button and a non-empty label', () => {
    const { getByTestId } = render(
      <ReturnArcCard
        weeks={fiveWeeks()}
        arc={arc()}
        onPause={noop}
        onResume={noop}
        onLeave={noop}
        onSit={noSit}
      />,
    );
    const leaveBtn = getByTestId('return-arc-leave');
    expect(leaveBtn.props.accessibilityRole).toBe('button');
    const label: string = leaveBtn.props.accessibilityLabel;
    expect(label).toBeTruthy();
    expect(label.length).toBeGreaterThan(0);
  });

  it('begin-session affordance renders with accessibilityRole button and a non-empty label', () => {
    const { getByTestId } = render(
      <ReturnArcCard
        weeks={fiveWeeks()}
        arc={arc()}
        onPause={noop}
        onResume={noop}
        onLeave={noop}
        onSit={noSit}
      />,
    );
    const beginSession = getByTestId('return-arc-begin-session');
    expect(beginSession.props.accessibilityRole).toBe('button');
    const label: string = beginSession.props.accessibilityLabel;
    expect(label).toBeTruthy();
    expect(label.length).toBeGreaterThan(0);
  });

  it('pressing begin-session reveals the guided Metta session', () => {
    const { getByTestId } = render(
      <ReturnArcCard
        weeks={fiveWeeks()}
        arc={arc({ week: 1, focus: 'self' })}
        onPause={noop}
        onResume={noop}
        onLeave={noop}
        onSit={noSit}
      />,
    );
    fireEvent.press(getByTestId('return-arc-begin-session'));
    expect(getByTestId('metta-sit-timer')).toHaveTextContent('20:00');
    expect(getByTestId('ritual-start')).toBeTruthy();
  });

  it('opening then closing the session calls none of onPause, onResume, or onLeave', () => {
    const onPause = jest.fn();
    const onResume = jest.fn();
    const onLeave = jest.fn();
    const { getByTestId } = render(
      <ReturnArcCard
        weeks={fiveWeeks()}
        arc={arc({ week: 1, focus: 'self' })}
        onPause={onPause}
        onResume={onResume}
        onLeave={onLeave}
        onSit={noSit}
      />,
    );
    fireEvent.press(getByTestId('return-arc-begin-session'));
    fireEvent.press(getByTestId('metta-session-close'));
    expect(onPause).not.toHaveBeenCalled();
    expect(onResume).not.toHaveBeenCalled();
    expect(onLeave).not.toHaveBeenCalled();
  });

  describe("today's sit (#3951)", () => {
    it("opens the sit on this week's title and framing from the server", () => {
      const { getByTestId, getAllByText } = render(
        <ReturnArcCard
          weeks={fiveWeeks()}
          arc={arc({ week: 2, focus: 'benefactor' })}
          onPause={noop}
          onResume={noop}
          onLeave={noop}
          onSit={noSit}
        />,
      );
      fireEvent.press(getByTestId('return-arc-begin-session'));
      // Once on the card and once in the open sit.
      expect(getAllByText('Toward a benefactor')).toHaveLength(2);
      expect(getAllByText('Frame two.')).toHaveLength(2);
    });

    it('a day not yet sat offers today\'s sit, not "Begin", and marks nothing done', () => {
      const { getByTestId, queryByTestId } = render(
        <ReturnArcCard
          weeks={fiveWeeks()}
          arc={arc()}
          onPause={noop}
          onResume={noop}
          onLeave={noop}
          onSit={noSit}
        />,
      );
      // The Return has already begun; the card's button opens the day's sit (#3971).
      expect(getByTestId('return-arc-begin-session')).toHaveTextContent(METTA_SESSION_SIT_TODAY);
      expect(getByTestId('return-arc-begin-session')).not.toHaveTextContent(METTA_SESSION_BEGIN);
      expect(queryByTestId('return-arc-sat-today')).toBeNull();
    });

    it('a day already sat says so gently and offers to sit again, never a count', () => {
      const { getByTestId } = render(
        <ReturnArcCard
          weeks={fiveWeeks()}
          arc={arc()}
          satToday
          onPause={noop}
          onResume={noop}
          onLeave={noop}
          onSit={noSit}
        />,
      );
      expect(getByTestId('return-arc-sat-today')).toHaveTextContent(`✓${METTA_SESSION_SAT_TODAY}`);
      const again = getByTestId('return-arc-begin-session');
      expect(again).toHaveTextContent(METTA_SESSION_SIT_AGAIN);
      expect(again.props.accessibilityLabel).toBe(METTA_SESSION_SIT_AGAIN_A11Y);
    });

    it('passes a finished sit through to onSit', async () => {
      jest.useFakeTimers();
      try {
        const onSit = jest.fn((_startedAt: string, _endedAt: string) => Promise.resolve());
        const { getByTestId } = render(
          <ReturnArcCard
            weeks={fiveWeeks()}
            arc={arc()}
            onPause={noop}
            onResume={noop}
            onLeave={noop}
            onSit={onSit}
          />,
        );
        fireEvent.press(getByTestId('return-arc-begin-session'));
        fireEvent.press(getByTestId('ritual-start'));
        act(() => {
          jest.advanceTimersByTime(METTA_SIT_MINUTES * 60_000);
        });
        await waitFor(() => expect(onSit).toHaveBeenCalledTimes(1));
      } finally {
        jest.useRealTimers();
      }
    });
  });

  describe('the showcase hero, merged with the greeting (#3971)', () => {
    function renderCard(overrides: Partial<ReturnArc> = {}, onOpenMap?: () => void) {
      return render(
        <ReturnArcCard
          weeks={fiveWeeks()}
          arc={arc(overrides)}
          onPause={noop}
          onResume={noop}
          onLeave={noop}
          onSit={noSit}
          onOpenMap={onOpenMap}
        />,
      );
    }

    it('sits on the dark showcase ground', () => {
      const { getByTestId } = renderCard();
      const style = StyleSheet.flatten(getByTestId('return-arc-card').props.style);
      expect(style.backgroundColor).toBe(showcase.canvas);
    });

    it('greets the person under a "Today" eyebrow, as the Journal hero does', () => {
      const { getByText, getByRole } = renderCard();
      expect(getByText('Today')).toBeTruthy();
      expect(getByRole('header')).toHaveTextContent(/^Good (morning|afternoon|evening)$/);
    });

    it('says the person is in the Return, and which of its five weeks', () => {
      const { getByTestId } = renderCard({ week: 3, focus: 'stranger' });
      expect(getByTestId('return-arc-position')).toHaveTextContent('The Return · Week 3 of 5');
    });

    it('says so when the Return is resting', () => {
      expect(returnHeroPosition(2, true)).toBe('The Return · Week 2 of 5 · Paused');
      const { getByTestId } = renderCard({ week: 2, paused: true });
      expect(getByTestId('return-arc-position')).toHaveTextContent(returnHeroPosition(2, true));
    });

    it('keeps the week title, framing, five segments and all three buttons', () => {
      const { getByText, getByTestId } = renderCard({ week: 2, focus: 'benefactor' });
      expect(getByText('Toward a benefactor')).toBeTruthy();
      expect(getByText('Frame two.')).toBeTruthy();
      for (let index = 0; index < RETURN_WEEK_COUNT; index += 1) {
        expect(getByTestId(`return-week-segment-${index}`)).toBeTruthy();
      }
      expect(getByTestId('return-arc-begin-session')).toBeTruthy();
      expect(getByTestId('return-arc-pause')).toBeTruthy();
      expect(getByTestId('return-arc-leave')).toBeTruthy();
    });

    it('opens the map from its position line when given the way there', () => {
      const onOpenMap = jest.fn();
      const { getByTestId } = renderCard({}, onOpenMap);
      const position = getByTestId('return-arc-position');
      expect(position.props.accessibilityRole).toBe('button');
      expect(position.props.accessibilityLabel).toBe(
        `${returnHeroPosition(1, false)}. Open the map`,
      );
      fireEvent.press(position);
      expect(onOpenMap).toHaveBeenCalledTimes(1);
    });

    it('offers no map cue where no way to the map is given', () => {
      const { getByTestId, queryByText } = renderCard();
      expect(getByTestId('return-arc-position').props.accessibilityRole).toBeUndefined();
      expect(queryByText('Open the map')).toBeNull();
    });
  });
});
