/* eslint-env jest */
/**
 * The Return's weekly practice (#3962): who to send metta to each week, the
 * basic instructions, and the Return's come-to-mind refinement — drawn from
 * the course's Blue chapter "The Return Journey: Five Weeks of Metta".
 */
import { describe, it, expect } from '@jest/globals';

import {
  METTA_PRACTICE_COPY_ENTRIES,
  METTA_PRACTICE_PEOPLE,
  METTA_PRACTICE_STEPS,
  mettaComeToMind,
  mettaComeToMindReminder,
} from '../mettaPracticeCopy';

import type { ReturnWeek } from '@/api';
import { ranksOrShames } from '@/features/Map/__tests__/copyIntentRule';

const ALL_FOCI: ReturnWeek['focus'][] = [
  'self',
  'benefactor',
  'stranger',
  'antagonist',
  'all_beings',
];
const ONE_PERSON_FOCI = ['benefactor', 'stranger', 'antagonist'] as const;

describe('METTA_PRACTICE_PEOPLE — who to send metta to, week by week', () => {
  it.each(ALL_FOCI)('the %s week lists who to send metta to', (focus) => {
    const people = METTA_PRACTICE_PEOPLE[focus];
    expect(people.length).toBeGreaterThan(0);
    for (const person of people) expect(person.trim().length).toBeGreaterThan(0);
  });

  it('the self week turns every phrase toward you', () => {
    expect(METTA_PRACTICE_PEOPLE.self.join(' ')).toMatch(/yourself/i);
  });

  it('the easy-to-love week names the course examples', () => {
    const people = METTA_PRACTICE_PEOPLE.benefactor.join(' ');
    for (const example of ['friend', 'child', 'grandparent', 'pet']) {
      expect(people).toContain(example);
    }
  });

  it('the acquaintance week names someone neutral', () => {
    const people = METTA_PRACTICE_PEOPLE.stranger.join(' ');
    for (const example of ['barista', 'neighbor', 'coworker']) {
      expect(people).toContain(example);
    }
  });

  it('the difficult week names who the chest tightens around', () => {
    expect(METTA_PRACTICE_PEOPLE.antagonist.join(' ')).toMatch(/hurt you/);
  });

  it('the whole-world week holds you and week four in the same field', () => {
    const people = METTA_PRACTICE_PEOPLE.all_beings.join(' ');
    expect(people).toMatch(/all beings/i);
    expect(people).toMatch(/\bYou\b/);
    expect(people).toMatch(/week four/i);
  });

  it('no week repeats a person in its own list', () => {
    for (const focus of ALL_FOCI) {
      const people = METTA_PRACTICE_PEOPLE[focus];
      expect(new Set(people).size).toBe(people.length);
    }
  });
});

describe('METTA_PRACTICE_STEPS — basic metta instructions', () => {
  it('walks from settling, through the phrases, to resting at the bell', () => {
    expect(METTA_PRACTICE_STEPS.length).toBeGreaterThanOrEqual(4);
    expect(METTA_PRACTICE_STEPS[0]).toMatch(/breath/i);
    expect(METTA_PRACTICE_STEPS.join(' ')).toMatch(/phrases/i);
    expect(METTA_PRACTICE_STEPS.at(-1)).toMatch(/bell/i);
  });

  it('never asks you to force the feeling', () => {
    expect(METTA_PRACTICE_STEPS.join(' ')).toMatch(/don.t force the feeling/i);
  });
});

describe('mettaComeToMind — send them metta briefly, then go back', () => {
  it.each(ALL_FOCI)('the %s week greets a wandering mind warmly', (focus) => {
    expect(mettaComeToMind(focus)).toMatch(/glad you noticed/);
    expect(mettaComeToMind(focus)).toMatch(/one brief round of the phrases/);
  });

  it.each(ONE_PERSON_FOCI)('the %s week goes back to the person of the week', (focus) => {
    expect(mettaComeToMind(focus)).toMatch(
      /Then all beings, then yourself, and go back to your person of the week\./,
    );
  });

  it('the self week widens to all beings and goes back to yourself', () => {
    expect(mettaComeToMind('self')).toMatch(/Then all beings, and go back to yourself\./);
  });

  it('the whole-world week turns to yourself and goes back to all beings', () => {
    expect(mettaComeToMind('all_beings')).toMatch(/Then yourself, and go back to all beings\./);
  });

  it('keeps the digression bounded: idle drift can go', () => {
    for (const focus of ALL_FOCI) expect(mettaComeToMind(focus)).toMatch(/idle drift/);
  });
});

describe('mettaComeToMindReminder — the one line beside the running timer', () => {
  const targets: [ReturnWeek['focus'], string][] = [
    ['self', 'yourself'],
    ['benefactor', 'your person of the week'],
    ['stranger', 'your person of the week'],
    ['antagonist', 'your person of the week'],
    ['all_beings', 'all beings'],
  ];

  it.each(targets)('the %s week goes back to %s', (focus, target) => {
    expect(mettaComeToMindReminder(focus)).toBe(
      `Someone came to mind? Offer them a round, then go back to ${target}.`,
    );
  });
});

describe('mettaPracticeCopy — balance-not-altitude intent rule', () => {
  it('sweeps every person, step and come-to-mind line', () => {
    expect(METTA_PRACTICE_COPY_ENTRIES).toEqual(
      expect.arrayContaining([
        ...METTA_PRACTICE_STEPS,
        ...METTA_PRACTICE_PEOPLE.antagonist,
        mettaComeToMind('stranger'),
        mettaComeToMindReminder('self'),
      ]),
    );
  });

  it('no entry ranks, shames, or counts days', () => {
    for (const entry of METTA_PRACTICE_COPY_ENTRIES) {
      expect(ranksOrShames(entry)).toBe(false);
      expect(entry).not.toMatch(/streak|missed|in a row|should/i);
    }
  });
});
