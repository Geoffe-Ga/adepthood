import { describe, expect, it } from '@jest/globals';

import {
  ALL_SCREENS_ON,
  DEPTHS_SECTION_TITLE,
  DEPTHS_SETTINGS_PATH,
  SCREEN_FLAGS,
  SCREEN_GROUPS,
  SCREENS_SETTINGS_NOTE,
  enabledScreenCount,
  isLastScreenOn,
  type ScreenFlags,
} from '../screens';

describe('the three screen groups (#4017)', () => {
  it('pairs each feature with its two screens, in order', () => {
    expect(
      SCREEN_GROUPS.map((group) => [group.title, group.screens.map((screen) => screen.label)]),
    ).toEqual([
      ['Journaling', ['Journal', 'Prompts']],
      ['Praxis', ['Habits', 'Practice']],
      ['APTITUDE', ['Course', 'Map']],
    ]);
  });

  it('gives every group a pitch and every screen a gain', () => {
    for (const group of SCREEN_GROUPS) {
      expect(group.pitch.length).toBeGreaterThan(0);
      for (const screen of group.screens) expect(screen.gain.length).toBeGreaterThan(0);
    }
  });

  it('lists the six store flags once each, Sangha excluded', () => {
    expect(SCREEN_FLAGS).toEqual([
      'enable_journal',
      'enable_prompts',
      'enable_habits',
      'enable_practices',
      'enable_course',
      'enable_map',
    ]);
    expect(new Set(SCREEN_FLAGS).size).toBe(SCREEN_FLAGS.length);
  });

  it('starts every screen on', () => {
    expect(Object.values(ALL_SCREENS_ON).every(Boolean)).toBe(true);
    expect(Object.keys(ALL_SCREENS_ON).sort()).toEqual([...SCREEN_FLAGS].sort());
  });
});

describe('the last screen stays on', () => {
  const onlyMap: ScreenFlags = {
    enable_journal: false,
    enable_prompts: false,
    enable_habits: false,
    enable_practices: false,
    enable_course: false,
    enable_map: true,
  };

  it('counts the screens left on', () => {
    expect(enabledScreenCount(ALL_SCREENS_ON)).toBe(SCREEN_FLAGS.length);
    expect(enabledScreenCount(onlyMap)).toBe(1);
  });

  it('marks only the sole remaining screen as the last one', () => {
    expect(isLastScreenOn(onlyMap, 'enable_map')).toBe(true);
    expect(isLastScreenOn(onlyMap, 'enable_journal')).toBe(false);
    expect(isLastScreenOn(ALL_SCREENS_ON, 'enable_map')).toBe(false);
  });
});

describe('where the screens live in Settings', () => {
  it('names the Settings section by its one title', () => {
    expect(DEPTHS_SECTION_TITLE).toBe('Choose your depths');
    expect(DEPTHS_SETTINGS_PATH).toBe('Settings › Choose your depths');
    expect(SCREENS_SETTINGS_NOTE).toContain(DEPTHS_SETTINGS_PATH);
  });
});
