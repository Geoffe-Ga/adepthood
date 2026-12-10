/* eslint-env jest */
import { describe, it, expect } from '@jest/globals';

import {
  METTA_SESSION_COPY_ENTRIES,
  METTA_SESSION_PHRASES,
  mettaHoldPrompt,
} from '../mettaSessionCopy';

import type { ReturnWeek } from '@/api';
import { ranksOrShames } from '@/features/Map/__tests__/copyIntentRule';

const ALL_FOCI: ReturnWeek['focus'][] = [
  'self',
  'benefactor',
  'stranger',
  'antagonist',
  'all_beings',
];

describe('mettaSessionCopy — balance-not-altitude intent rule', () => {
  it('exposes at least one copy entry to sweep', () => {
    expect(METTA_SESSION_COPY_ENTRIES.length).toBeGreaterThan(0);
  });

  it('no METTA_SESSION_COPY_ENTRIES entry ranks or shames the person', () => {
    for (const entry of METTA_SESSION_COPY_ENTRIES) {
      expect(ranksOrShames(entry)).toBe(false);
    }
  });

  it('every focus has a non-empty phrase list', () => {
    for (const focus of ALL_FOCI) {
      const phrases = METTA_SESSION_PHRASES[focus];
      expect(Array.isArray(phrases)).toBe(true);
      expect(phrases.length).toBeGreaterThan(0);
      for (const phrase of phrases) {
        expect(typeof phrase).toBe('string');
        expect(phrase.length).toBeGreaterThan(0);
      }
    }
  });
});

describe("METTA_SESSION_PHRASES — the course's wording (#3962)", () => {
  it('turns the four wishes inward in the self week', () => {
    expect(METTA_SESSION_PHRASES.self).toEqual([
      'May I be safe.',
      'May I be happy.',
      'May I be healthy.',
      'May I live with ease.',
    ]);
  });

  it.each(['benefactor', 'stranger'] as const)(
    'offers the four wishes outward in the %s week',
    (focus) => {
      expect(METTA_SESSION_PHRASES[focus]).toEqual([
        'May you be safe.',
        'May you be happy.',
        'May you be healthy.',
        'May you live with ease.',
      ]);
    },
  );

  it('adds the softer line in the difficult week, for when the full phrases will not come', () => {
    expect(METTA_SESSION_PHRASES.antagonist).toEqual([
      'May you be safe.',
      'May you be happy.',
      'May you be healthy.',
      'May you live with ease.',
      'May you be free from the suffering that makes you act this way.',
    ]);
  });

  it('widens to all beings in the last week', () => {
    expect(METTA_SESSION_PHRASES.all_beings.at(-1)).toBe('May all beings live with ease.');
  });
});

describe('mettaHoldPrompt — "who will you hold?" in weeks 2-4 only (#3951)', () => {
  it.each(['benefactor', 'stranger', 'antagonist'] as const)(
    'the %s week asks who the person will hold',
    (focus) => {
      expect(mettaHoldPrompt(focus)).toMatch(/^Who will you hold this week\?/);
    },
  );

  it.each(['self', 'all_beings'] as const)('the %s week asks no one to be chosen', (focus) => {
    expect(mettaHoldPrompt(focus)).toBeNull();
  });

  it('nothing counts days or names a missed one', () => {
    for (const entry of METTA_SESSION_COPY_ENTRIES) {
      expect(entry).not.toMatch(/streak|missed|in a row|behind/i);
    }
  });
});
