/* eslint-env jest */
/**
 * The Return's week on the Practice tab (#3973): this week's metta plays in
 * the player in place of the person's own practice — the same twenty-minute
 * sit the card's modal timed (#3951), on the shared ritual engine. A finished
 * sit is noted once; cancelling notes nothing and costs nothing.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';
import { Text } from 'react-native';

jest.mock('@/hooks/useReducedMotion', () => ({
  useReducedMotion: () => true,
}));

import { METTA_PRACTICE_PEOPLE, mettaComeToMindReminder } from '../mettaPracticeCopy';
import {
  METTA_SESSION_HOLD_PROMPTS,
  METTA_SESSION_NOTED,
  METTA_SESSION_NOTE_FAILED,
  METTA_SESSION_PHRASES,
  METTA_SESSION_REST,
  METTA_SESSION_SAT_TODAY,
} from '../mettaSessionCopy';
import ReturnPracticePlayer from '../ReturnPracticePlayer';
import { METTA_PRACTICE_NAMES, METTA_SIT_MINUTES } from '../returnWeekPractice';

import type { ReturnArc, ReturnWeek } from '@/api';
import type { EngineDeps } from '@/features/Practice/engine/types';

const MINUTE_MS = 60_000;
const SIT_MS = METTA_SIT_MINUTES * MINUTE_MS;
/** Longer than the server's 180-minute ceiling on one sit (METTA_SIT_MAX_MINUTES). */
const LONG_PAUSE_MS = 200 * MINUTE_MS;
const NOW = Date.parse('2026-12-04T15:00:00.000Z');

const SELF_WEEK: ReturnWeek = {
  week_number: 1,
  focus: 'self',
  title: 'Coming home to steady ground',
  framing: 'Begin with the one person who is always here.',
};

const BENEFACTOR_WEEK: ReturnWeek = {
  week_number: 2,
  focus: 'benefactor',
  title: 'Someone who has held you',
  framing: 'Bring to mind someone whose care once steadied you.',
};

function arcFor(week: ReturnWeek, overrides: Partial<ReturnArc> = {}): ReturnArc {
  return {
    started_at: '2026-12-01T00:00:00Z',
    paused: false,
    week: week.week_number,
    focus: week.focus,
    complete: false,
    ...overrides,
  };
}

/** Silent adapters on the real (faked) clock, so no bell plays in a test. */
function quietDeps(): EngineDeps {
  return {
    now: () => Date.now(),
    setIntervalMs: (cb, ms) => setInterval(cb, ms),
    clearIntervalMs: (handle) => clearInterval(handle),
    audio: { play: () => undefined, dispose: () => undefined },
    haptics: { cue: () => undefined },
  };
}

type SitFn = (startedAt: string, endedAt: string) => Promise<void>;

type PlayerProps = React.ComponentProps<typeof ReturnPracticePlayer>;

function renderPlayer(
  overrides: Partial<PlayerProps> = {},
): ReturnType<typeof render> & { onSitComplete: jest.Mock<SitFn> } {
  const onSitComplete = jest.fn<SitFn>(() => Promise.resolve());
  const week = overrides.week ?? SELF_WEEK;
  const utils = render(
    <ReturnPracticePlayer
      arc={arcFor(week)}
      week={week}
      satToday={false}
      onSitComplete={onSitComplete}
      engineDeps={quietDeps()}
      {...overrides}
    />,
  );
  return { ...utils, onSitComplete };
}

/** Advance the faked clock and let the engine's ticker observe it. */
function sitFor(ms: number): void {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

describe('ReturnPracticePlayer — the week as the active practice (#3973)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("names the week's practice for the one it turns toward, and the Return's place", () => {
    const { getByTestId } = renderPlayer({ week: BENEFACTOR_WEEK });
    expect(getByTestId('return-practice-name')).toHaveTextContent(METTA_PRACTICE_NAMES.benefactor);
    expect(getByTestId('return-practice-position')).toHaveTextContent('The Return · Week 2 of 5');
  });

  it('says the arc is resting while it rests', () => {
    const { getByTestId } = renderPlayer({
      week: BENEFACTOR_WEEK,
      arc: arcFor(BENEFACTOR_WEEK, { paused: true }),
    });
    expect(getByTestId('return-practice-position')).toHaveTextContent(
      'The Return · Week 2 of 5 · Paused',
    );
  });

  it('opens on a twenty-minute timer', () => {
    const { getByTestId } = renderPlayer();
    expect(getByTestId('meditation-time-remaining')).toHaveTextContent('20:00');
    expect(getByTestId('ritual-start')).toBeTruthy();
  });

  it.each([SELF_WEEK, BENEFACTOR_WEEK])(
    'names who to send metta to in week $week_number before the sit begins',
    (week) => {
      const { getByTestId, getByText } = renderPlayer({ week });
      expect(getByTestId('metta-sit-whom')).toBeTruthy();
      for (const person of METTA_PRACTICE_PEOPLE[week.focus]) {
        expect(getByText(person)).toBeTruthy();
      }
    },
  );

  it('asks who you will hold in a week that turns toward one other person', () => {
    const { getByTestId } = renderPlayer({ week: BENEFACTOR_WEEK });
    expect(getByTestId('metta-sit-hold-prompt')).toHaveTextContent(
      METTA_SESSION_HOLD_PROMPTS.benefactor,
    );
  });

  it('asks no one to be chosen in the self week', () => {
    const { queryByTestId } = renderPlayer({ week: SELF_WEEK });
    expect(queryByTestId('metta-sit-hold-prompt')).toBeNull();
  });

  it("counts down once begun, folds the header and guide away, and offers the week's phrases", () => {
    const { getByTestId, getByText, queryByTestId } = renderPlayer();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(MINUTE_MS);
    expect(getByTestId('meditation-time-remaining')).toHaveTextContent('19:00');
    for (const phrase of METTA_SESSION_PHRASES.self) expect(getByText(phrase)).toBeTruthy();
    expect(getByTestId('metta-sit-come-to-mind-reminder')).toHaveTextContent(
      mettaComeToMindReminder('self'),
    );
    expect(queryByTestId('metta-sit-whom')).toBeNull();
    expect(queryByTestId('return-practice-position')).toBeNull();
    // The name stays, as the player's own identity header keeps its title.
    expect(getByTestId('return-practice-name')).toBeTruthy();
  });

  it('shows no phrases before the sit begins', () => {
    const { queryByTestId } = renderPlayer();
    expect(queryByTestId('metta-sit-phrases')).toBeNull();
  });

  it('notes a finished sit exactly once, with both instants', async () => {
    const { getByTestId, onSitComplete } = renderPlayer();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(SIT_MS);
    sitFor(MINUTE_MS);
    await waitFor(() => expect(onSitComplete).toHaveBeenCalledTimes(1));
    expect(onSitComplete).toHaveBeenCalledWith(
      new Date(NOW).toISOString(),
      new Date(NOW + SIT_MS).toISOString(),
    );
  });

  it('rests and says the sit is noted once the server confirms', async () => {
    const { getByTestId, findByText, getByText } = renderPlayer();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(SIT_MS);
    expect(await findByText(METTA_SESSION_NOTED)).toBeTruthy();
    expect(getByText(METTA_SESSION_REST)).toBeTruthy();
  });

  it('time spent paused does not count toward the sit', async () => {
    const { getByTestId, onSitComplete } = renderPlayer();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(5 * MINUTE_MS);
    fireEvent.press(getByTestId('ritual-pause'));
    sitFor(10 * MINUTE_MS);
    expect(onSitComplete).not.toHaveBeenCalled();
    fireEvent.press(getByTestId('ritual-resume'));
    sitFor(15 * MINUTE_MS);
    await waitFor(() => expect(onSitComplete).toHaveBeenCalledTimes(1));
  });

  it('notes a long-paused sit as its active twenty minutes, and retries that same window (#3957)', async () => {
    const onSitComplete = jest
      .fn<SitFn>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(undefined);
    const { getByTestId, findByText } = renderPlayer({ onSitComplete });
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(5 * MINUTE_MS);
    fireEvent.press(getByTestId('ritual-pause'));
    sitFor(LONG_PAUSE_MS);
    fireEvent.press(getByTestId('ritual-resume'));
    sitFor(15 * MINUTE_MS);
    expect(await findByText(METTA_SESSION_NOTE_FAILED)).toBeTruthy();
    const endedAt = NOW + SIT_MS + LONG_PAUSE_MS;
    const activeWindow = [
      new Date(endedAt - SIT_MS).toISOString(),
      new Date(endedAt).toISOString(),
    ];
    expect(onSitComplete.mock.calls).toEqual([activeWindow]);

    fireEvent.press(getByTestId('metta-sit-note-retry'));
    expect(await findByText(METTA_SESSION_NOTED)).toBeTruthy();
    expect(onSitComplete.mock.calls).toEqual([activeWindow, activeWindow]);
  });

  it('cancelling mid-sit returns to the opening without noting anything', () => {
    const { getByTestId, onSitComplete } = renderPlayer();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(3 * MINUTE_MS);
    fireEvent.press(getByTestId('ritual-cancel'));
    expect(getByTestId('meditation-time-remaining')).toHaveTextContent('20:00');
    sitFor(SIT_MS);
    expect(onSitComplete).not.toHaveBeenCalled();
  });

  it('leaving mid-sit notes nothing', () => {
    const { getByTestId, onSitComplete, unmount } = renderPlayer();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(12 * MINUTE_MS);
    unmount();
    sitFor(SIT_MS);
    expect(onSitComplete).not.toHaveBeenCalled();
  });

  it('a sit that could not be noted says it still happened and offers to try again', async () => {
    const onSitComplete = jest
      .fn<SitFn>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(undefined);
    const { getByTestId, findByText } = renderPlayer({ onSitComplete });
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(SIT_MS);
    expect(await findByText(METTA_SESSION_NOTE_FAILED)).toBeTruthy();
    fireEvent.press(getByTestId('metta-sit-note-retry'));
    expect(await findByText(METTA_SESSION_NOTED)).toBeTruthy();
    expect(onSitComplete).toHaveBeenCalledTimes(2);
    expect(onSitComplete.mock.calls[1]).toEqual(onSitComplete.mock.calls[0]);
  });

  it('done after a finished sit opens a fresh one at twenty minutes', async () => {
    const { getByTestId, findByText, queryByText } = renderPlayer();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(SIT_MS);
    await findByText(METTA_SESSION_NOTED);
    const done = getByTestId('return-practice-done');
    expect(done.props.accessibilityRole).toBe('button');
    fireEvent.press(done);
    expect(getByTestId('meditation-time-remaining')).toHaveTextContent('20:00');
    expect(getByTestId('ritual-start')).toBeTruthy();
    expect(queryByText(METTA_SESSION_NOTED)).toBeNull();
  });

  it('keeps its foot mounted across Done, so a habit log still on its way lands (#4158)', async () => {
    const left = jest.fn<() => void>();
    const Foot = ({ sitting }: { sitting: boolean }): React.JSX.Element => {
      React.useEffect(() => () => left(), []);
      return <Text testID="foot">{sitting ? 'sitting' : 'at rest'}</Text>;
    };
    const { getByTestId, findByText } = renderPlayer({
      renderFooter: (sitting) => <Foot sitting={sitting} />,
    });
    expect(getByTestId('foot')).toHaveTextContent('at rest');
    fireEvent.press(getByTestId('ritual-start'));
    expect(getByTestId('foot')).toHaveTextContent('sitting');
    sitFor(SIT_MS);
    await findByText(METTA_SESSION_NOTED);
    expect(getByTestId('foot')).toHaveTextContent('at rest');
    fireEvent.press(getByTestId('return-practice-done'));
    expect(left).not.toHaveBeenCalled();
  });

  it('marks a day already sat with a quiet check, and says nothing on a day not yet sat', () => {
    const sat = renderPlayer({ satToday: true });
    expect(sat.getByTestId('return-practice-sat-today')).toHaveTextContent(
      `✓${METTA_SESSION_SAT_TODAY}`,
    );
    sat.unmount();
    const notYet = renderPlayer({ satToday: false });
    expect(notYet.queryByTestId('return-practice-sat-today')).toBeNull();
  });
});
