import { describe, expect, it } from '@jest/globals';
import { render, within } from '@testing-library/react-native';
import { ArrowRight, Check } from 'lucide-react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

import type { IntervalBellConfig } from '../../engine/types';
import IntervalBellView from '../IntervalBellView';
import { SessionSurfaceProvider, UMBER_SURFACE } from '../sessionSurface';
import { SESSION_LIST_MAX_HEIGHT } from '../shared/sessionStyles';

import { fakeControls, fakeState } from './fixtures';

const config: IntervalBellConfig = {
  mode: 'interval_bell',
  duration_minutes: 20,
  interval_minutes: 5,
  bell_tone: 'tibetan_bell',
};

describe('IntervalBellView', () => {
  it('names opening, interval and closing bells without engine enum strings', () => {
    const screen = render(
      <IntervalBellView
        config={config}
        state={fakeState({ status: 'idle' })}
        controls={fakeControls()}
      />,
    );
    expect(screen.getByText('Opening bell')).toBeTruthy();
    expect(screen.getAllByText('Interval bell')).toHaveLength(3);
    expect(screen.getByText('Closing bell')).toBeTruthy();
    for (const internal of ['start_bell', 'interval_bell', 'end_bell'])
      expect(screen.queryByText(internal)).toBeNull();
  });

  it('renders the time until the next bell from nextCueAtMs - elapsedMs', () => {
    const { getByTestId } = render(
      <IntervalBellView
        config={config}
        state={fakeState({
          status: 'running',
          elapsedMs: 4 * 60_000,
          nextCueAtMs: 5 * 60_000,
        })}
        controls={fakeControls()}
      />,
    );
    expect(getByTestId('interval-bell-next').props.children).toBe('01:00');
  });

  it('lists every scheduled cue offset and marks the upcoming one', () => {
    const { getByTestId } = render(
      <IntervalBellView
        config={config}
        state={fakeState({ status: 'running', cuesStruck: 2, nextCueAtMs: 10 * 60_000 })}
        controls={fakeControls()}
      />,
    );
    // 4 intervals + start + end = 6 rows
    expect(getByTestId('interval-bell-offsets')).toBeTruthy();
    // First struck row shows the check mark
    expect(within(getByTestId('interval-bell-row-mark-0')).UNSAFE_getByType(Check)).toBeTruthy();
    // Third row (index 2 after two struck) is the upcoming row
    expect(
      within(getByTestId(`interval-bell-row-mark-${10 * 60_000}`)).UNSAFE_getByType(ArrowRight),
    ).toBeTruthy();
  });

  it('renders 00:00 when there is no next cue (final bell struck)', () => {
    const { getByTestId } = render(
      <IntervalBellView
        config={config}
        state={fakeState({ status: 'complete', nextCueAtMs: null, cuesStruck: 6 })}
        controls={fakeControls()}
      />,
    );
    expect(getByTestId('interval-bell-next').props.children).toBe('00:00');
  });

  it('renders the shared controls bar', () => {
    const { getByTestId } = render(
      <IntervalBellView
        config={config}
        state={fakeState({ status: 'idle' })}
        controls={fakeControls()}
      />,
    );
    expect(getByTestId('ritual-start')).toBeTruthy();
  });

  it('caps the offsets list at the shared session list height', () => {
    const { getByTestId } = render(
      <SessionSurfaceProvider value={UMBER_SURFACE}>
        <IntervalBellView
          config={config}
          state={fakeState({ status: 'running', nextCueAtMs: 5 * 60_000 })}
          controls={fakeControls()}
        />
      </SessionSurfaceProvider>,
    );
    expect(typeof SESSION_LIST_MAX_HEIGHT).toBe('number');
    const flattened = StyleSheet.flatten(getByTestId('interval-bell-offsets').props.style) as {
      maxHeight?: number;
    };
    expect(flattened.maxHeight).toBe(SESSION_LIST_MAX_HEIGHT);
  });
});
