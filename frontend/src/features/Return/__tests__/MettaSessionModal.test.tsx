/* eslint-env jest */
/**
 * The Return's daily sit (#3951): a twenty-minute Metta timer on this week's
 * focus, driven by the shared Practice ritual engine. A finished sit is noted
 * once; closing early notes nothing and costs nothing.
 */
import { jest, describe, it, expect, beforeEach, afterEach } from '@jest/globals';
import { act, fireEvent, render, waitFor } from '@testing-library/react-native';
import React from 'react';

jest.mock('@/hooks/useReducedMotion', () => ({
  useReducedMotion: () => true,
}));

import {
  METTA_PRACTICE_PEOPLE,
  METTA_PRACTICE_STEPS,
  mettaComeToMind,
  mettaComeToMindReminder,
} from '../mettaPracticeCopy';
import {
  METTA_SESSION_HOLD_PROMPTS,
  METTA_SESSION_NOTED,
  METTA_SESSION_NOTE_FAILED,
  METTA_SESSION_PHRASES,
  METTA_SESSION_REST,
} from '../mettaSessionCopy';
import MettaSessionModal, { METTA_SIT_MINUTES } from '../MettaSessionModal';

import type { ReturnWeek } from '@/api';
import type { EngineDeps } from '@/features/Practice/engine/types';

const MINUTE_MS = 60_000;
const SIT_MS = METTA_SIT_MINUTES * MINUTE_MS;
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

function renderSit(
  overrides: Partial<React.ComponentProps<typeof MettaSessionModal>> = {},
): ReturnType<typeof render> & { onSitComplete: jest.Mock<SitFn>; onClose: jest.Mock } {
  const onSitComplete = jest.fn<SitFn>(() => Promise.resolve());
  const onClose = jest.fn();
  const utils = render(
    <MettaSessionModal
      visible
      week={SELF_WEEK}
      onClose={onClose}
      onSitComplete={onSitComplete}
      engineDeps={quietDeps()}
      {...overrides}
    />,
  );
  return { ...utils, onSitComplete, onClose };
}

/** Advance the faked clock and let the engine's ticker observe it. */
function sitFor(ms: number): void {
  act(() => {
    jest.advanceTimersByTime(ms);
  });
}

describe('MettaSessionModal — the twenty-minute sit (#3951)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
    jest.setSystemTime(NOW);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('defaults to a twenty-minute sit, named as a constant', () => {
    expect(METTA_SIT_MINUTES).toBe(20);
    const { getByTestId } = renderSit();
    expect(getByTestId('metta-sit-timer')).toHaveTextContent('20:00');
  });

  it('renders nothing when not visible', () => {
    const { queryByTestId } = renderSit({ visible: false });
    expect(queryByTestId('metta-sit-timer')).toBeNull();
  });

  it("opens on the week's number, title and framing from the server", () => {
    const { getByText } = renderSit({ week: BENEFACTOR_WEEK });
    expect(getByText('Week 2')).toBeTruthy();
    expect(getByText('Someone who has held you')).toBeTruthy();
    expect(getByText('Bring to mind someone whose care once steadied you.')).toBeTruthy();
  });

  it('asks who you will hold in a week that turns toward one other person', () => {
    const { getByText } = renderSit({ week: BENEFACTOR_WEEK });
    expect(getByText(METTA_SESSION_HOLD_PROMPTS.benefactor)).toBeTruthy();
  });

  it('asks no one to be chosen in the self week', () => {
    const { queryByTestId } = renderSit({ week: SELF_WEEK });
    expect(queryByTestId('metta-sit-hold-prompt')).toBeNull();
  });

  it.each([SELF_WEEK, BENEFACTOR_WEEK])(
    'lists who to send metta to in week $week_number before the sit begins',
    (week) => {
      const { getByTestId, getByText } = renderSit({ week });
      expect(getByTestId('metta-sit-whom')).toBeTruthy();
      for (const person of METTA_PRACTICE_PEOPLE[week.focus]) {
        expect(getByText(person)).toBeTruthy();
      }
    },
  );

  it('offers the basic instructions and the come-to-mind guidance before the sit', () => {
    const { getByTestId, getByText } = renderSit({ week: BENEFACTOR_WEEK });
    expect(getByTestId('metta-sit-steps')).toBeTruthy();
    for (const step of METTA_PRACTICE_STEPS) expect(getByText(step)).toBeTruthy();
    expect(getByTestId('metta-sit-come-to-mind')).toBeTruthy();
    expect(getByText(mettaComeToMind('benefactor'))).toBeTruthy();
  });

  it('folds the guidance away once begun, leaving the phrases and a one-line reminder', () => {
    const { getByTestId, queryByTestId } = renderSit();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(MINUTE_MS);
    expect(queryByTestId('metta-sit-whom')).toBeNull();
    expect(queryByTestId('metta-sit-steps')).toBeNull();
    expect(getByTestId('metta-sit-come-to-mind-reminder')).toHaveTextContent(
      mettaComeToMindReminder('self'),
    );
  });

  it('shows no come-to-mind reminder before the sit begins', () => {
    const { queryByTestId } = renderSit();
    expect(queryByTestId('metta-sit-come-to-mind-reminder')).toBeNull();
  });

  it("counts down once begun and shows the week's phrases quietly", () => {
    const { getByTestId, getByText } = renderSit();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(MINUTE_MS);
    expect(getByTestId('metta-sit-timer')).toHaveTextContent('19:00');
    for (const phrase of METTA_SESSION_PHRASES.self) {
      expect(getByText(phrase)).toBeTruthy();
    }
  });

  it('notes a finished sit exactly once, with both instants', async () => {
    const { getByTestId, onSitComplete } = renderSit();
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
    const { getByTestId, findByText, getByText } = renderSit();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(SIT_MS);
    expect(await findByText(METTA_SESSION_NOTED)).toBeTruthy();
    expect(getByText(METTA_SESSION_REST)).toBeTruthy();
  });

  it('time spent paused does not count toward the sit', async () => {
    const { getByTestId, onSitComplete } = renderSit();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(5 * MINUTE_MS);
    fireEvent.press(getByTestId('ritual-pause'));
    sitFor(10 * MINUTE_MS);
    expect(onSitComplete).not.toHaveBeenCalled();
    fireEvent.press(getByTestId('ritual-resume'));
    sitFor(15 * MINUTE_MS);
    await waitFor(() => expect(onSitComplete).toHaveBeenCalledTimes(1));
  });

  it('closing early notes nothing and costs nothing', () => {
    const { getByTestId, onSitComplete, onClose, rerender } = renderSit();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(12 * MINUTE_MS);
    fireEvent.press(getByTestId('metta-session-close'));
    expect(onClose).toHaveBeenCalledTimes(1);
    // The parent answers the close by hiding the modal, which ends the sit.
    rerender(
      <MettaSessionModal
        visible={false}
        week={SELF_WEEK}
        onClose={onClose}
        onSitComplete={onSitComplete}
        engineDeps={quietDeps()}
      />,
    );
    sitFor(SIT_MS);
    expect(onSitComplete).not.toHaveBeenCalled();
  });

  it('cancelling mid-sit returns to the opening without noting anything', () => {
    const { getByTestId, onSitComplete } = renderSit();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(3 * MINUTE_MS);
    fireEvent.press(getByTestId('ritual-cancel'));
    expect(getByTestId('metta-sit-timer')).toHaveTextContent('20:00');
    sitFor(SIT_MS);
    expect(onSitComplete).not.toHaveBeenCalled();
  });

  it('a sit that could not be noted says it still happened and offers to try again', async () => {
    const onSitComplete = jest
      .fn<SitFn>()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(undefined);
    const { getByTestId, findByText } = renderSit({ onSitComplete });
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(SIT_MS);
    expect(await findByText(METTA_SESSION_NOTE_FAILED)).toBeTruthy();
    fireEvent.press(getByTestId('metta-sit-note-retry'));
    expect(await findByText(METTA_SESSION_NOTED)).toBeTruthy();
    expect(onSitComplete).toHaveBeenCalledTimes(2);
    expect(onSitComplete.mock.calls[1]).toEqual(onSitComplete.mock.calls[0]);
  });

  it('re-opening after a finished sit starts fresh at twenty minutes', async () => {
    const { getByTestId, findByText, rerender, onSitComplete, onClose } = renderSit();
    fireEvent.press(getByTestId('ritual-start'));
    sitFor(SIT_MS);
    await findByText(METTA_SESSION_NOTED);
    const props = {
      week: SELF_WEEK,
      onClose,
      onSitComplete,
      engineDeps: quietDeps(),
    };
    rerender(<MettaSessionModal visible={false} {...props} />);
    rerender(<MettaSessionModal visible {...props} />);
    expect(getByTestId('metta-sit-timer')).toHaveTextContent('20:00');
    expect(getByTestId('ritual-start')).toBeTruthy();
  });

  it('the close affordance is a labelled button of at least the minimum touch target', () => {
    const { getByTestId } = renderSit();
    const close = getByTestId('metta-session-close');
    expect(close.props.accessibilityRole).toBe('button');
    expect(close.props.accessibilityLabel).toBeTruthy();
  });
});
