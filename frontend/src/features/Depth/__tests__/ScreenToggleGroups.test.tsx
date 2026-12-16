import { describe, expect, it, jest } from '@jest/globals';
import { fireEvent, render, within } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

import {
  ALL_SCREENS_ON,
  LAST_SCREEN_EXPLANATION,
  SCREEN_GROUPS,
  type ScreenFlags,
} from '../screens';
import { ScreenToggleGroups } from '../ScreenToggleGroups';

import { touchTarget } from '@/design/tokens';

const ONLY_COURSE: ScreenFlags = {
  enable_journal: false,
  enable_prompts: false,
  enable_habits: false,
  enable_practices: false,
  enable_course: true,
  enable_map: false,
};

function renderGroups(values: ScreenFlags = ALL_SCREENS_ON, onChange = jest.fn()) {
  return render(<ScreenToggleGroups values={values} onChange={onChange} testIDPrefix="depth" />);
}

describe('ScreenToggleGroups', () => {
  it('renders each feature with its pitch and its two switches', () => {
    const { getByTestId } = renderGroups();

    for (const group of SCREEN_GROUPS) {
      const section = getByTestId(`depth-group-${group.key}`);
      expect(within(section).getByRole('header', { name: group.title })).toBeTruthy();
      expect(within(section).getByText(group.pitch)).toBeTruthy();
      for (const screen of group.screens) {
        const toggle = within(section).getByTestId(`depth-toggle-${screen.key}`);
        expect(toggle.props.accessibilityLabel).toBe(screen.label);
        expect(toggle.props.accessibilityHint).toBe(screen.gain);
        expect(within(section).getByTestId(`depth-gain-${screen.key}`).props.children).toBe(
          screen.gain,
        );
      }
    }
  });

  it('shows each switch at the value it is given', () => {
    const { getByTestId } = renderGroups({ ...ALL_SCREENS_ON, enable_map: false });

    expect(getByTestId('depth-toggle-map').props.value).toBe(false);
    expect(getByTestId('depth-toggle-map').props.accessibilityState.checked).toBe(false);
    expect(getByTestId('depth-toggle-journal').props.value).toBe(true);
  });

  it('reports a flip as the flag and its new value', () => {
    const onChange = jest.fn();
    const { getByTestId } = renderGroups(ALL_SCREENS_ON, onChange);

    fireEvent(getByTestId('depth-toggle-prompts'), 'valueChange', false);

    expect(onChange).toHaveBeenCalledWith('enable_prompts', false);
  });

  it('disables the last screen left on and says why', () => {
    const { getByTestId, queryByTestId, getByText } = renderGroups(ONLY_COURSE);

    const course = getByTestId('depth-toggle-course');
    expect(course.props.disabled).toBe(true);
    expect(course.props.accessibilityState.disabled).toBe(true);
    expect(getByTestId('depth-locked-course').props.children).toBe(LAST_SCREEN_EXPLANATION);
    expect(getByText(LAST_SCREEN_EXPLANATION)).toBeTruthy();
    expect(getByTestId('depth-toggle-map').props.disabled).toBe(false);
    expect(queryByTestId('depth-locked-map')).toBeNull();
  });

  it('never disables a switch while two or more screens are on', () => {
    const { getAllByRole, queryByText } = renderGroups();

    for (const sw of getAllByRole('switch')) expect(sw.props.disabled).toBe(false);
    expect(queryByText(LAST_SCREEN_EXPLANATION)).toBeNull();
  });

  it('gives every row at least the minimum touch target', () => {
    const { getByTestId } = renderGroups();

    for (const group of SCREEN_GROUPS) {
      for (const screen of group.screens) {
        const flat = StyleSheet.flatten(getByTestId(`depth-row-${screen.key}`).props.style) as {
          minHeight?: number;
        };
        expect(flat.minHeight ?? 0).toBeGreaterThanOrEqual(touchTarget.minimum);
      }
    }
  });
});
