/* eslint-env jest */
/**
 * The Return's week as a practice (#3973): the name the Practice tab plays it
 * under, and the description and instructions its details show, built from the
 * week the server sends and the course's guide.
 */
import { describe, it, expect } from '@jest/globals';

import {
  METTA_PRACTICE_COME_TO_MIND_LABEL,
  METTA_PRACTICE_PEOPLE,
  METTA_PRACTICE_STEPS,
  METTA_PRACTICE_WHOM_LABEL,
  mettaComeToMind,
} from '../mettaPracticeCopy';
import {
  METTA_PRACTICE_NAMES,
  METTA_SIT_MINUTES,
  RETURN_SIT_CONFIG,
  returnWeekPractice,
} from '../returnWeekPractice';

import type { ReturnWeek } from '@/api';
import { ranksOrShames } from '@/features/Map/__tests__/copyIntentRule';

const WEEK: ReturnWeek = {
  week_number: 2,
  focus: 'benefactor',
  title: 'Someone who has held you',
  framing: 'Bring to mind someone easy to love.',
};

const ALL_FOCI: ReturnWeek['focus'][] = [
  'self',
  'benefactor',
  'stranger',
  'antagonist',
  'all_beings',
];

describe('METTA_PRACTICE_NAMES', () => {
  it.each(ALL_FOCI)('names the %s week for the one it turns toward', (focus) => {
    expect(METTA_PRACTICE_NAMES[focus]).toMatch(/^Metta for /);
  });

  it('names every week differently', () => {
    expect(new Set(Object.values(METTA_PRACTICE_NAMES)).size).toBe(ALL_FOCI.length);
  });

  it('never ranks or shames', () => {
    for (const name of Object.values(METTA_PRACTICE_NAMES)) expect(ranksOrShames(name)).toBe(false);
  });
});

describe('RETURN_SIT_CONFIG', () => {
  it('is a twenty-minute timer with a bell at each end', () => {
    expect(METTA_SIT_MINUTES).toBe(20);
    expect(RETURN_SIT_CONFIG).toEqual({
      mode: 'meditation_timer',
      duration_minutes: METTA_SIT_MINUTES,
      start_bell: true,
      end_bell: true,
    });
  });
});

describe('returnWeekPractice', () => {
  const practice = returnWeekPractice(WEEK);

  it("is named for this week's person and plays the twenty-minute sit", () => {
    expect(practice.name).toBe(METTA_PRACTICE_NAMES.benefactor);
    expect(practice.mode).toBe('meditation_timer');
    expect(practice.mode_config).toEqual(RETURN_SIT_CONFIG);
    expect(practice.default_duration_minutes).toBe(METTA_SIT_MINUTES);
  });

  it("describes the week in the server's words and lists who to send metta to", () => {
    expect(practice.description.startsWith(WEEK.framing)).toBe(true);
    expect(practice.description).toContain(`${METTA_PRACTICE_WHOM_LABEL}:`);
    for (const person of METTA_PRACTICE_PEOPLE.benefactor) {
      expect(practice.description).toContain(`• ${person}`);
    }
  });

  it('gives the steps in order, then what to do when someone comes to mind', () => {
    METTA_PRACTICE_STEPS.forEach((step, index) => {
      expect(practice.instructions).toContain(`${index + 1}. ${step}`);
    });
    expect(practice.instructions).toContain(`${METTA_PRACTICE_COME_TO_MIND_LABEL}:`);
    expect(practice.instructions.endsWith(mettaComeToMind('benefactor'))).toBe(true);
  });

  it('changes with the week', () => {
    const self = returnWeekPractice({ ...WEEK, week_number: 1, focus: 'self' });
    expect(self.name).not.toBe(practice.name);
    expect(self.description).toContain(METTA_PRACTICE_PEOPLE.self[0]);
    expect(self.instructions).toContain(mettaComeToMind('self'));
  });
});
