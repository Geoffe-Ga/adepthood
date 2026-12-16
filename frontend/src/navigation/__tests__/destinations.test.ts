import { describe, expect, it } from '@jest/globals';
import { Bell, BookOpen, Compass, Flower2, NotebookPen, Sprout } from 'lucide-react-native';

import { ALL_SCREENS_ON, SCREEN_FLAGS } from '@/features/Depth/screens';
import {
  NAV_DESTINATIONS,
  landingDestination,
  visibleDestinations,
} from '@/navigation/destinations';

describe('NAV_DESTINATIONS', () => {
  it('has exactly six entries in the fixed nav order', () => {
    expect(NAV_DESTINATIONS).toHaveLength(6);
    expect(NAV_DESTINATIONS.map((d) => d.name)).toEqual([
      'Journal',
      'Prompts',
      'Habits',
      'Practice',
      'Course',
      'Map',
    ]);
  });

  it('maps each destination to its lucide icon by identity', () => {
    expect(NAV_DESTINATIONS[0]?.icon).toBe(NotebookPen);
    expect(NAV_DESTINATIONS[1]?.icon).toBe(Bell);
    expect(NAV_DESTINATIONS[2]?.icon).toBe(Sprout);
    expect(NAV_DESTINATIONS[3]?.icon).toBe(Flower2);
    expect(NAV_DESTINATIONS[4]?.icon).toBe(BookOpen);
    expect(NAV_DESTINATIONS[5]?.icon).toBe(Compass);
  });

  it('ties every destination to the screen flag that shows or hides it (#4017)', () => {
    expect(NAV_DESTINATIONS.map((d) => [d.name, d.flag])).toEqual([
      ['Journal', 'enable_journal'],
      ['Prompts', 'enable_prompts'],
      ['Habits', 'enable_habits'],
      ['Practice', 'enable_practices'],
      ['Course', 'enable_course'],
      ['Map', 'enable_map'],
    ]);
  });

  it('covers every screen flag the chooser and Settings offer, once', () => {
    expect(NAV_DESTINATIONS.map((d) => d.flag).sort()).toEqual([...SCREEN_FLAGS].sort());
  });

  it('uses the screen name as the label for every destination', () => {
    NAV_DESTINATIONS.forEach((destination) => {
      expect(destination.label).toBe(destination.name);
    });
  });
});

describe('visibleDestinations and landingDestination (#4017)', () => {
  const allOn = { ...ALL_SCREENS_ON };

  it('keeps every destination while every screen is on, landing on Journal', () => {
    expect(visibleDestinations(allOn).map((d) => d.name)).toEqual(
      NAV_DESTINATIONS.map((d) => d.name),
    );
    expect(landingDestination(allOn)).toBe('Journal');
  });

  it('drops a toggled-off screen and keeps the registry order', () => {
    const flags = { ...allOn, enable_prompts: false, enable_map: false };
    expect(visibleDestinations(flags).map((d) => d.name)).toEqual([
      'Journal',
      'Habits',
      'Practice',
      'Course',
    ]);
  });

  it('lands on the first enabled destination when Journal is off', () => {
    expect(landingDestination({ ...allOn, enable_journal: false })).toBe('Prompts');
    expect(
      landingDestination({
        ...allOn,
        enable_journal: false,
        enable_prompts: false,
        enable_habits: false,
      }),
    ).toBe('Practice');
  });

  it('falls back to Journal if every screen were somehow off', () => {
    const none = Object.fromEntries(SCREEN_FLAGS.map((flag) => [flag, false])) as typeof allOn;
    expect(landingDestination(none)).toBe('Journal');
  });
});
