/* eslint-env jest */
/**
 * The first-login screen chooser (#4017): after the editorial panels, a new
 * account sees the three features -- Journaling, Praxis, APTITUDE -- each with
 * a short pitch and two switches, then a closing step that names where in
 * Settings the choice can be changed later. The screen is presentational: it
 * hands its choices to ``onComplete`` and the gate persists them.
 */
import { jest, beforeEach, describe, it, expect } from '@jest/globals';
import { fireEvent, render, within } from '@testing-library/react-native';
import React from 'react';

let mockReduced = false;
jest.mock('@/hooks/useReducedMotion', () => ({
  useReducedMotion: () => mockReduced,
}));

const TEST_WIDTH = 400;
jest.mock('react-native/Libraries/Utilities/useWindowDimensions', () => ({
  __esModule: true,
  default: () => ({ width: TEST_WIDTH, height: 800, scale: 1, fontScale: 1 }),
}));

import {
  RETURNING_SCREENS_STEP,
  WELCOME_DONE_STEP,
  WELCOME_PANELS,
  WELCOME_SCREENS_STEP,
} from '../welcomeContent';
import { WelcomeScreen } from '../WelcomeScreen';

import {
  ALL_SCREENS_ON,
  DEPTHS_SECTION_TITLE,
  LAST_SCREEN_EXPLANATION,
  SCREEN_GROUPS,
  SCREENS_SETTINGS_NOTE,
} from '@/features/Depth/screens';

beforeEach(() => {
  mockReduced = false;
});

const setup = () => {
  const onComplete = jest.fn();
  const utils = render(<WelcomeScreen onComplete={onComplete} />);
  return { onComplete, ...utils };
};

type Utils = ReturnType<typeof setup>;

/** Page to the last editorial panel and open the chooser from it. */
function openChooser({ getByTestId }: Utils): void {
  fireEvent(getByTestId('welcome-pager'), 'momentumScrollEnd', {
    nativeEvent: {
      contentOffset: { x: (WELCOME_PANELS.length - 1) * TEST_WIDTH },
      layoutMeasurement: { width: TEST_WIDTH },
    },
  });
  fireEvent.press(getByTestId('welcome-choose-screens'));
}

describe('WelcomeScreen — the screen chooser (#4017)', () => {
  it('opens from the last panel instead of finishing the welcome', () => {
    const utils = setup();

    openChooser(utils);

    expect(utils.onComplete).not.toHaveBeenCalled();
    const chooser = utils.getByTestId('welcome-screens-step');
    expect(within(chooser).getByText(WELCOME_SCREENS_STEP.title)).toBeTruthy();
    expect(within(chooser).getByText(WELCOME_SCREENS_STEP.body)).toBeTruthy();
  });

  it('pitches each feature above its two switches, every switch on', () => {
    const utils = setup();
    openChooser(utils);

    for (const group of SCREEN_GROUPS) {
      const block = utils.getByTestId(`welcome-screens-group-${group.key}`);
      expect(within(block).getByRole('header', { name: group.title })).toBeTruthy();
      expect(within(block).getByText(group.pitch)).toBeTruthy();
      for (const screen of group.screens) {
        const toggle = within(block).getByTestId(`welcome-screens-toggle-${screen.key}`);
        expect(toggle.props.value).toBe(true);
      }
    }
  });

  it('finishes by naming where in Settings the screens can be changed', () => {
    const utils = setup();
    openChooser(utils);

    fireEvent.press(utils.getByTestId('welcome-screens-continue'));

    const done = utils.getByTestId('welcome-done-step');
    const note = within(done).getByTestId('welcome-screens-settings-note');
    expect(note.props.children).toBe(WELCOME_DONE_STEP.body);
    expect(WELCOME_DONE_STEP.body).toContain(`Settings › ${DEPTHS_SECTION_TITLE}`);
    expect(WELCOME_DONE_STEP.body).toContain('Settings › Choose your depths');
    expect(utils.onComplete).not.toHaveBeenCalled();
  });

  it('hands every choice to onComplete when Begin is pressed', () => {
    const utils = setup();
    openChooser(utils);

    fireEvent(utils.getByTestId('welcome-screens-toggle-journal'), 'valueChange', false);
    fireEvent(utils.getByTestId('welcome-screens-toggle-map'), 'valueChange', false);
    fireEvent.press(utils.getByTestId('welcome-screens-continue'));
    fireEvent.press(utils.getByTestId('welcome-begin'));

    expect(utils.onComplete).toHaveBeenCalledTimes(1);
    expect(utils.onComplete).toHaveBeenCalledWith({
      ...ALL_SCREENS_ON,
      enable_journal: false,
      enable_map: false,
    });
  });

  it('saves the defaults explicitly when nothing was changed', () => {
    const utils = setup();
    openChooser(utils);

    fireEvent.press(utils.getByTestId('welcome-screens-continue'));
    fireEvent.press(utils.getByTestId('welcome-begin'));

    expect(utils.onComplete).toHaveBeenCalledWith(ALL_SCREENS_ON);
  });

  it('keeps the last screen on, with the reason beside it', () => {
    const utils = setup();
    openChooser(utils);
    const others = SCREEN_GROUPS.flatMap((group) => group.screens).filter(
      (screen) => screen.key !== 'course',
    );

    for (const screen of others) {
      fireEvent(utils.getByTestId(`welcome-screens-toggle-${screen.key}`), 'valueChange', false);
    }

    expect(utils.getByTestId('welcome-screens-toggle-course').props.disabled).toBe(true);
    expect(utils.getByText(LAST_SCREEN_EXPLANATION)).toBeTruthy();
  });

  it('Skip shows where in Settings the screens live before it closes', () => {
    const { getByTestId, queryByTestId, onComplete } = setup();

    fireEvent.press(getByTestId('welcome-skip'));

    expect(onComplete).not.toHaveBeenCalled();
    expect(getByTestId('welcome-done-step')).toBeTruthy();
    expect(getByTestId('welcome-screens-settings-note').props.children).toBe(SCREENS_SETTINGS_NOTE);
    expect(SCREENS_SETTINGS_NOTE).toContain(`Settings › ${DEPTHS_SECTION_TITLE}`);
    expect(queryByTestId('welcome-skip')).toBeNull();
  });

  it('Skip on the chooser keeps the defaults and writes no choices', () => {
    const utils = setup();
    openChooser(utils);

    fireEvent(utils.getByTestId('welcome-screens-toggle-journal'), 'valueChange', false);
    fireEvent.press(utils.getByTestId('welcome-skip'));
    expect(utils.onComplete).not.toHaveBeenCalled();
    fireEvent.press(utils.getByTestId('welcome-begin'));

    expect(utils.onComplete).toHaveBeenCalledTimes(1);
    expect(utils.onComplete).toHaveBeenCalledWith(null);
  });

  it('Skip on the first panel finishes once with no choices', () => {
    const { getByTestId, onComplete } = setup();

    fireEvent.press(getByTestId('welcome-skip'));
    fireEvent.press(getByTestId('welcome-begin'));
    fireEvent.press(getByTestId('welcome-begin'));

    expect(onComplete).toHaveBeenCalledTimes(1);
    expect(onComplete).toHaveBeenCalledWith(null);
  });

  it('a double-tapped Begin hands the choices over once', () => {
    const utils = setup();
    openChooser(utils);
    fireEvent.press(utils.getByTestId('welcome-screens-continue'));

    const begin = utils.getByTestId('welcome-begin');
    fireEvent.press(begin);
    fireEvent.press(begin);

    expect(utils.onComplete).toHaveBeenCalledTimes(1);
  });
});

describe('WelcomeScreen — the chooser offered once to an older account (#4047 follow-up)', () => {
  const COURSE_OFF = { ...ALL_SCREENS_ON, enable_course: false };

  const setupReturning = () => {
    const onComplete = jest.fn();
    const utils = render(
      <WelcomeScreen onComplete={onComplete} variant="returning" initialChoices={COURSE_OFF} />,
    );
    return { onComplete, ...utils };
  };

  it('opens straight on the chooser, with copy for someone already here', () => {
    const utils = setupReturning();

    expect(utils.queryByTestId('welcome-pager')).toBeNull();
    const chooser = utils.getByTestId('welcome-screens-step');
    expect(within(chooser).getByText(RETURNING_SCREENS_STEP.eyebrow)).toBeTruthy();
    expect(within(chooser).getByText(RETURNING_SCREENS_STEP.body)).toBeTruthy();
  });

  it('starts every switch where the account already has it', () => {
    const utils = setupReturning();

    expect(utils.getByTestId('welcome-screens-toggle-course').props.value).toBe(false);
    expect(utils.getByTestId('welcome-screens-toggle-journal').props.value).toBe(true);
  });

  it('hands over the choices on Continue then Begin', () => {
    const utils = setupReturning();
    fireEvent(utils.getByTestId('welcome-screens-toggle-map'), 'valueChange', false);

    fireEvent.press(utils.getByTestId('welcome-screens-continue'));
    fireEvent.press(utils.getByTestId('welcome-begin'));

    expect(utils.onComplete).toHaveBeenCalledTimes(1);
    expect(utils.onComplete).toHaveBeenCalledWith({ ...COURSE_OFF, enable_map: false });
  });

  it('Skip keeps the account as it is and still names where the screens live', () => {
    const utils = setupReturning();

    expect(utils.getByTestId('welcome-skip').props.accessibilityLabel).toBe(
      'Skip choosing screens',
    );
    fireEvent.press(utils.getByTestId('welcome-skip'));

    expect(utils.getByTestId('welcome-screens-settings-note')).toBeTruthy();
    fireEvent.press(utils.getByTestId('welcome-begin'));
    expect(utils.onComplete).toHaveBeenCalledWith(null);
  });
});
