/* eslint-env jest */
import { readFileSync } from 'node:fs';

import { describe, it, expect, beforeEach, jest } from '@jest/globals';
import { fireEvent, render, within } from '@testing-library/react-native';
import React from 'react';
import { StyleSheet } from 'react-native';

// ---------------------------------------------------------------------------
// Store mock — returns selector values from a mutable state object.
// All four rings default to true; individual tests override via setMockState.
// ---------------------------------------------------------------------------

const mockLoad = jest.fn<() => Promise<void>>(() => Promise.resolve());
const mockUpdate = jest.fn<(partial: Record<string, boolean>, token?: string) => Promise<void>>(
  () => Promise.resolve(),
);

type MockState = {
  enable_habits: boolean;
  enable_practices: boolean;
  enable_course: boolean;
  enable_sangha: boolean;
  enable_journal: boolean;
  enable_prompts: boolean;
  enable_map: boolean;
};

let mockStoreState: MockState = {
  enable_habits: true,
  enable_practices: true,
  enable_course: true,
  enable_sangha: true,
  enable_journal: true,
  enable_prompts: true,
  enable_map: true,
};

const setMockState = (patch: Partial<MockState>): void => {
  mockStoreState = { ...mockStoreState, ...patch };
};

// The Return's switch owns its state through ``useReturnMode`` and is pinned in
// ``ReturnModeRow.test.tsx``; here it would only need a navigator (#3950).
jest.mock('@/features/Settings/ReturnModeRow', () => ({
  __esModule: true,
  default: () => null,
}));

jest.mock('@/store/useDepthPreferencesStore', () => ({
  useDepthPreferencesStore: jest.fn((selector: (_s: MockState) => unknown) =>
    selector(mockStoreState),
  ),
  selectEnableHabits: (s: MockState): boolean => s.enable_habits,
  selectEnablePractices: (s: MockState): boolean => s.enable_practices,
  selectEnableCourse: (s: MockState): boolean => s.enable_course,
  selectEnableSangha: (s: MockState): boolean => s.enable_sangha,
  selectEnableJournal: (s: MockState): boolean => s.enable_journal,
  selectEnablePrompts: (s: MockState): boolean => s.enable_prompts,
  selectEnableMap: (s: MockState): boolean => s.enable_map,
  // Expose actions on the store mock so the component can call them
  get load() {
    return mockLoad;
  },
  get update() {
    return mockUpdate;
  },
}));

// ---------------------------------------------------------------------------
// Auth mock — exposes token alongside the existing logout.
// ---------------------------------------------------------------------------

const mockToken = 'test-token-abc';
const mockLogout = jest.fn<() => Promise<void>>(() => Promise.resolve());

jest.mock('@/context/AuthContext', () => ({
  useAuth: () => ({ logout: mockLogout, token: mockToken }),
}));

// ---------------------------------------------------------------------------
// Config mock — this file pins the fully configured build, where all four
// depths have a destination and so all four switches are offered. The
// unconfigured branch (no Sangha switch without a Sangha door) lives in
// ChooseDepthsSection.sanghaDoor.test.tsx.
// ---------------------------------------------------------------------------

jest.mock('@/config', () => ({
  SANGHA_INVITE_URL: 'https://discord.gg/example-sangha',
}));

import ChooseDepthsSection from '../ChooseDepthsSection';

import { touchTarget } from '@/design/tokens';
import {
  DEPTHS_SECTION_TITLE,
  LAST_SCREEN_EXPLANATION,
  SCREEN_GROUPS,
} from '@/features/Depth/screens';
import { backendPath } from '@/testing/backendSource';

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Read the flattened minHeight from a node's style prop. */
function flatMinHeight(node: { props: { style: unknown } }): number {
  const flat = StyleSheet.flatten(node.props.style) as { minHeight?: number };
  return flat.minHeight ?? 0;
}

// ---------------------------------------------------------------------------
// Reset between tests
// ---------------------------------------------------------------------------

beforeEach(() => {
  jest.clearAllMocks();
  mockStoreState = {
    enable_habits: true,
    enable_practices: true,
    enable_course: true,
    enable_sangha: true,
    enable_journal: true,
    enable_prompts: true,
    enable_map: true,
  };
});

// ---------------------------------------------------------------------------
// Section presence and copy
// ---------------------------------------------------------------------------

describe('ChooseDepthsSection — section-level copy', () => {
  it('renders the section with testID "settings-group-depths"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('settings-group-depths')).toBeTruthy();
  });

  it('renders the section title "Choose your depths"', () => {
    const { getByText } = render(<ChooseDepthsSection />);
    expect(getByText('Choose your depths')).toBeTruthy();
  });

  // The Course is optional but not ungated: its chapters drip out across each
  // stage, and the owner asked that the depths copy say so (#3057 C18, B20).
  it('renders the rings framing caption verbatim, naming the Course schedule', () => {
    const { getByText } = render(<ChooseDepthsSection />);
    expect(
      getByText(
        'Turn any depth on or off whenever it fits your life. Turning one off is a choice, not a loss. Some readings follow a schedule.',
      ),
    ).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Floor statement
// ---------------------------------------------------------------------------

describe('ChooseDepthsSection — journal floor statement', () => {
  it('renders testID "depths-floor-statement"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depths-floor-statement')).toBeTruthy();
  });

  it('the floor element carries accessibilityRole="text"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depths-floor-statement').props.accessibilityRole).toBe('text');
  });

  it('renders the floor line verbatim (em dash U+2014)', () => {
    const { getByText } = render(<ChooseDepthsSection />);
    expect(
      getByText(
        'Your journal is the floor beneath everything — and, like every screen here, yours to keep or set aside. Nothing below is required.',
      ),
    ).toBeTruthy();
  });

  it('the floor statement is contained within the section', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    const section = getByTestId('settings-group-depths');
    expect(within(section).getByTestId('depths-floor-statement')).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// Ring row labels
// ---------------------------------------------------------------------------

describe('ChooseDepthsSection — ring row labels', () => {
  it('renders the label "Habits"', () => {
    const { getByText } = render(<ChooseDepthsSection />);
    expect(getByText('Habits')).toBeTruthy();
  });

  it('renders the label "Practice", the name its screen wears in the drawer', () => {
    const { getByText } = render(<ChooseDepthsSection />);
    expect(getByText('Practice')).toBeTruthy();
  });

  it('renders the label "Course"', () => {
    const { getByText } = render(<ChooseDepthsSection />);
    expect(getByText('Course')).toBeTruthy();
  });

  it('renders the label "Sangha"', () => {
    const { getByText } = render(<ChooseDepthsSection />);
    expect(getByText('Sangha')).toBeTruthy();
  });
});

describe('ChooseDepthsSection — honest gain under every depth', () => {
  const gains = {
    habits: 'Build one habit from one minute a day across three weeks.',
    practices: 'Grow a practice from one minute to 45 minutes across the arc.',
    course: 'Explore ten capacities through readings paced by the calendar.',
    sangha: 'Find company that helps you feel less alone in the room you are actually in.',
  } as const;

  for (const [depth, gain] of Object.entries(gains)) {
    it(`${depth} renders its gain and gives the switch the same accessible hint`, () => {
      const { getByTestId, getByText } = render(<ChooseDepthsSection />);

      expect(getByText(gain)).toBeTruthy();
      expect(getByTestId(`depth-gain-${depth}`).props.children).toBe(gain);
      expect(getByTestId(`depth-toggle-${depth}`).props.accessibilityHint).toBe(gain);
    });
  }

  it('keeps the practice duration grounded in the canonical course description', () => {
    const about = readFileSync(
      backendPath('content', 'markdown', 'resources', '02-about.md'),
      'utf8',
    );
    expect(about).toMatch(/a practice that starts\s+at one minute and climbs to forty-five/iu);
    expect(gains.practices).toBe('Grow a practice from one minute to 45 minutes across the arc.');
  });
});

// ---------------------------------------------------------------------------
// Exactly seven switch elements: six screens plus the Sangha (#4017)
// ---------------------------------------------------------------------------

describe('ChooseDepthsSection — switch count (six screens and the Sangha)', () => {
  it('renders exactly seven elements with accessibilityRole="switch"', () => {
    const { getAllByRole } = render(<ChooseDepthsSection />);
    const switches = getAllByRole('switch');
    expect(switches).toHaveLength(7);
  });

  it('does NOT render a switch with testID "depth-toggle-floor" or any floor-related switch', () => {
    const { queryByTestId } = render(<ChooseDepthsSection />);
    expect(queryByTestId('depth-toggle-floor')).toBeNull();
  });

  it('does NOT render a disabled switch while several screens are on', () => {
    const { getAllByRole } = render(<ChooseDepthsSection />);
    const switches = getAllByRole('switch');
    for (const sw of switches) {
      expect(sw.props.accessibilityState?.disabled).not.toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// Switch testIDs
// ---------------------------------------------------------------------------

describe('ChooseDepthsSection — switch testIDs', () => {
  it('renders testID "depth-toggle-habits"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-habits')).toBeTruthy();
  });

  it('renders testID "depth-toggle-practices"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-practices')).toBeTruthy();
  });

  it('renders testID "depth-toggle-course"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-course')).toBeTruthy();
  });

  it('renders testID "depth-toggle-sangha"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-sangha')).toBeTruthy();
  });
});

// ---------------------------------------------------------------------------
// UI reflects persisted store state (no local mirror)
// ---------------------------------------------------------------------------

describe('ChooseDepthsSection — renders store state, not local state', () => {
  it('course switch is false when store reports enable_course: false', () => {
    setMockState({ enable_course: false });
    const { getByTestId } = render(<ChooseDepthsSection />);
    const courseSwitch = getByTestId('depth-toggle-course');
    expect(courseSwitch.props.value).toBe(false);
    expect(courseSwitch.props.accessibilityState.checked).toBe(false);
  });

  it('the other three switches remain true when only enable_course is false', () => {
    setMockState({ enable_course: false });
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-habits').props.value).toBe(true);
    expect(getByTestId('depth-toggle-practices').props.value).toBe(true);
    expect(getByTestId('depth-toggle-sangha').props.value).toBe(true);
  });

  it('habits switch reflects enable_habits: false from store', () => {
    setMockState({ enable_habits: false });
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-habits').props.value).toBe(false);
    expect(getByTestId('depth-toggle-habits').props.accessibilityState.checked).toBe(false);
  });

  it('practices switch reflects enable_practices: false from store', () => {
    setMockState({ enable_practices: false });
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-practices').props.value).toBe(false);
    expect(getByTestId('depth-toggle-practices').props.accessibilityState.checked).toBe(false);
  });

  it('sangha switch reflects enable_sangha: false from store', () => {
    setMockState({ enable_sangha: false });
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-sangha').props.value).toBe(false);
    expect(getByTestId('depth-toggle-sangha').props.accessibilityState.checked).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Load on mount
// ---------------------------------------------------------------------------

describe('ChooseDepthsSection — load on mount', () => {
  it('calls store load(token) exactly once on mount', () => {
    render(<ChooseDepthsSection />);
    expect(mockLoad).toHaveBeenCalledTimes(1);
    expect(mockLoad).toHaveBeenCalledWith(mockToken);
  });
});

// ---------------------------------------------------------------------------
// Per-ring toggle dispatch
// ---------------------------------------------------------------------------

describe('ChooseDepthsSection — toggle dispatch: Habits', () => {
  it('firing onValueChange(false) on the Habits switch calls update({ enable_habits: false }, token)', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    fireEvent(getByTestId('depth-toggle-habits'), 'valueChange', false);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledWith({ enable_habits: false }, mockToken);
  });

  it('firing onValueChange(true) on the Habits switch calls update({ enable_habits: true }, token)', () => {
    setMockState({ enable_habits: false });
    const { getByTestId } = render(<ChooseDepthsSection />);
    fireEvent(getByTestId('depth-toggle-habits'), 'valueChange', true);
    expect(mockUpdate).toHaveBeenCalledWith({ enable_habits: true }, mockToken);
  });
});

describe('ChooseDepthsSection — toggle dispatch: Practices', () => {
  it('firing onValueChange(false) on the Practices switch calls update({ enable_practices: false }, token)', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    fireEvent(getByTestId('depth-toggle-practices'), 'valueChange', false);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledWith({ enable_practices: false }, mockToken);
  });
});

describe('ChooseDepthsSection — toggle dispatch: Course', () => {
  it('firing onValueChange(false) on the Course switch calls update({ enable_course: false }, token)', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    fireEvent(getByTestId('depth-toggle-course'), 'valueChange', false);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledWith({ enable_course: false }, mockToken);
  });
});

describe('ChooseDepthsSection — toggle dispatch: Sangha', () => {
  it('firing onValueChange(false) on the Sangha switch calls update({ enable_sangha: false }, token)', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    fireEvent(getByTestId('depth-toggle-sangha'), 'valueChange', false);
    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledWith({ enable_sangha: false }, mockToken);
  });
});

describe('ChooseDepthsSection — toggle dispatch: key isolation', () => {
  it('toggling Habits does NOT pass enable_practices key', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    fireEvent(getByTestId('depth-toggle-habits'), 'valueChange', false);
    const calledWith = mockUpdate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.keys(calledWith)).not.toContain('enable_practices');
    expect(Object.keys(calledWith)).not.toContain('enable_course');
    expect(Object.keys(calledWith)).not.toContain('enable_sangha');
  });

  it('toggling Sangha does NOT pass enable_habits key', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    fireEvent(getByTestId('depth-toggle-sangha'), 'valueChange', false);
    const calledWith = mockUpdate.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(Object.keys(calledWith)).not.toContain('enable_habits');
    expect(Object.keys(calledWith)).not.toContain('enable_practices');
    expect(Object.keys(calledWith)).not.toContain('enable_course');
  });
});

// ---------------------------------------------------------------------------
// Accessibility — roles, labels, accessibilityState.checked, touch targets
// ---------------------------------------------------------------------------

describe('ChooseDepthsSection — accessibility: roles and labels', () => {
  it('depth-toggle-habits has accessibilityRole="switch"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-habits').props.accessibilityRole).toBe('switch');
  });

  it('depth-toggle-practices has accessibilityRole="switch"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-practices').props.accessibilityRole).toBe('switch');
  });

  it('depth-toggle-course has accessibilityRole="switch"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-course').props.accessibilityRole).toBe('switch');
  });

  it('depth-toggle-sangha has accessibilityRole="switch"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-sangha').props.accessibilityRole).toBe('switch');
  });

  it('depth-toggle-habits has a non-empty accessibilityLabel containing "Habits"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    const label: string = getByTestId('depth-toggle-habits').props.accessibilityLabel;
    expect(typeof label).toBe('string');
    expect(label.length).toBeGreaterThan(0);
    expect(label).toMatch(/Habits/);
  });

  it('depth-toggle-practices has a non-empty accessibilityLabel containing "Practice"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    const label: string = getByTestId('depth-toggle-practices').props.accessibilityLabel;
    expect(label.length).toBeGreaterThan(0);
    expect(label).toMatch(/Practice/);
  });

  it('depth-toggle-course has a non-empty accessibilityLabel containing "Course"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    const label: string = getByTestId('depth-toggle-course').props.accessibilityLabel;
    expect(label.length).toBeGreaterThan(0);
    expect(label).toMatch(/Course/);
  });

  it('depth-toggle-sangha has a non-empty accessibilityLabel containing "Sangha"', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    const label: string = getByTestId('depth-toggle-sangha').props.accessibilityLabel;
    expect(label.length).toBeGreaterThan(0);
    expect(label).toMatch(/Sangha/);
  });
});

describe('ChooseDepthsSection — accessibility: accessibilityState.checked tracks value', () => {
  it('checked is true for all four switches when all rings are on', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-habits').props.accessibilityState.checked).toBe(true);
    expect(getByTestId('depth-toggle-practices').props.accessibilityState.checked).toBe(true);
    expect(getByTestId('depth-toggle-course').props.accessibilityState.checked).toBe(true);
    expect(getByTestId('depth-toggle-sangha').props.accessibilityState.checked).toBe(true);
  });

  it('checked matches value when all rings are off', () => {
    setMockState({
      enable_habits: false,
      enable_practices: false,
      enable_course: false,
      enable_sangha: false,
    });
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(getByTestId('depth-toggle-habits').props.accessibilityState.checked).toBe(false);
    expect(getByTestId('depth-toggle-practices').props.accessibilityState.checked).toBe(false);
    expect(getByTestId('depth-toggle-course').props.accessibilityState.checked).toBe(false);
    expect(getByTestId('depth-toggle-sangha').props.accessibilityState.checked).toBe(false);
  });
});

describe('ChooseDepthsSection — accessibility: touch targets ≥44dp', () => {
  it('the Habits switch row meets the 44dp minimum touch target via minHeight', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(flatMinHeight(getByTestId('depth-row-habits'))).toBeGreaterThanOrEqual(
      touchTarget.minimum,
    );
  });

  it('the Practices switch row meets the 44dp minimum touch target via minHeight', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(flatMinHeight(getByTestId('depth-row-practices'))).toBeGreaterThanOrEqual(
      touchTarget.minimum,
    );
  });

  it('the Course switch row meets the 44dp minimum touch target via minHeight', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(flatMinHeight(getByTestId('depth-row-course'))).toBeGreaterThanOrEqual(
      touchTarget.minimum,
    );
  });

  it('the Sangha switch row meets the 44dp minimum touch target via minHeight', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    expect(flatMinHeight(getByTestId('depth-row-sangha'))).toBeGreaterThanOrEqual(
      touchTarget.minimum,
    );
  });
});

// ---------------------------------------------------------------------------
// The six screens, grouped as on the first-login chooser (#4017)
// ---------------------------------------------------------------------------

describe('ChooseDepthsSection — screens grouped by feature (#4017)', () => {
  it('takes its title from the one constant the first-login note names', () => {
    const { getByRole } = render(<ChooseDepthsSection />);
    expect(getByRole('header', { name: DEPTHS_SECTION_TITLE })).toBeTruthy();
  });

  it('groups the six screens under Journaling, Praxis and APTITUDE, Sangha after them', () => {
    const { getByTestId } = render(<ChooseDepthsSection />);
    const section = getByTestId('settings-group-depths');

    for (const group of SCREEN_GROUPS) {
      const block = within(section).getByTestId(`depth-group-${group.key}`);
      expect(within(block).getByText(group.pitch)).toBeTruthy();
      for (const screen of group.screens) {
        expect(within(block).getByTestId(`depth-toggle-${screen.key}`)).toBeTruthy();
      }
    }
    expect(within(section).getByTestId('depth-toggle-sangha')).toBeTruthy();
  });

  it.each([
    ['journal', 'enable_journal'],
    ['prompts', 'enable_prompts'],
    ['map', 'enable_map'],
  ])('turning %s off dispatches only %s', (key, flag) => {
    const { getByTestId } = render(<ChooseDepthsSection />);

    fireEvent(getByTestId(`depth-toggle-${key}`), 'valueChange', false);

    expect(mockUpdate).toHaveBeenCalledTimes(1);
    expect(mockUpdate).toHaveBeenCalledWith({ [flag]: false }, mockToken);
  });

  it('locks the last screen on, says why, and leaves the Sangha free', () => {
    setMockState({
      enable_journal: false,
      enable_prompts: false,
      enable_habits: false,
      enable_practices: false,
      enable_course: false,
    });
    const { getByTestId } = render(<ChooseDepthsSection />);

    expect(getByTestId('depth-toggle-map').props.disabled).toBe(true);
    expect(getByTestId('depth-locked-map').props.children).toBe(LAST_SCREEN_EXPLANATION);
    expect(getByTestId('depth-toggle-sangha').props.disabled).toBeFalsy();
  });
});
