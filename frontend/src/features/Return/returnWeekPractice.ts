/**
 * The Return's week as a practice (#3973). While an arc runs, the Practice tab
 * plays this week's metta in place of the person's own practice, and its
 * details show what any practice's details show: a description (the week's
 * framing, and who to send metta to) and instructions (how to sit, and what to
 * do when someone comes to mind). Built from the week the server sends and the
 * course's guide in ``mettaPracticeCopy``, so the guide is written once.
 *
 * The practice is never a catalog row: it has no server id and is never
 * assigned, so the person's own practice is untouched and returns the moment
 * the arc ends.
 */
import {
  METTA_PRACTICE_COME_TO_MIND_LABEL,
  METTA_PRACTICE_PEOPLE,
  METTA_PRACTICE_STEPS,
  METTA_PRACTICE_WHOM_LABEL,
  mettaComeToMind,
} from './mettaPracticeCopy';

import type { PracticeItem, ReturnArc, ReturnWeek } from '@/api';
import type { MeditationTimerConfig } from '@/features/Practice/engine/types';

type Focus = ReturnWeek['focus'];

/** The Return's daily sit: twenty minutes, per the owner's "20 min, classic foci". */
export const METTA_SIT_MINUTES = 20;

/** A bell to open the sit and one to close it, so eyes can stay shut throughout. */
export const RETURN_SIT_CONFIG: MeditationTimerConfig = {
  mode: 'meditation_timer',
  duration_minutes: METTA_SIT_MINUTES,
  start_bell: true,
  end_bell: true,
};

/** Each week's practice, named for the one it turns toward. */
export const METTA_PRACTICE_NAMES: Readonly<Record<Focus, string>> = {
  self: 'Metta for yourself',
  benefactor: 'Metta for someone easy to love',
  stranger: 'Metta for someone neutral',
  antagonist: 'Metta for someone difficult',
  all_beings: 'Metta for all beings',
};

/**
 * Stands in for a catalog id the practice never has. Negative, so it can never
 * name a real practice; nothing posts against it.
 */
const NO_CATALOG_ID = -1;

/** The Return is not a stage of the course, so the practice names none. */
const NO_STAGE = 0;

const PARAGRAPH = '\n\n';

/** The week's framing, then who its circle holds. */
function describe(week: ReturnWeek): string {
  const people = METTA_PRACTICE_PEOPLE[week.focus].map((person) => `• ${person}`);
  return [week.framing, [`${METTA_PRACTICE_WHOM_LABEL}:`, ...people].join('\n')].join(PARAGRAPH);
}

/** The steps of a sit in order, then the Return's come-to-mind refinement. */
function instruct(focus: Focus): string {
  const steps = METTA_PRACTICE_STEPS.map((step, index) => `${index + 1}. ${step}`).join('\n');
  return [steps, `${METTA_PRACTICE_COME_TO_MIND_LABEL}:\n${mettaComeToMind(focus)}`].join(
    PARAGRAPH,
  );
}

/**
 * The arc's current week: the server's copy for it, or — if the week list has
 * not arrived — the arc's own week and focus with no title to show.
 */
export function returnWeekOf(weeks: readonly ReturnWeek[], arc: ReturnArc): ReturnWeek {
  return weeks[arc.week - 1] ?? { week_number: arc.week, focus: arc.focus, title: '', framing: '' };
}

/** This week of the Return, shaped as the practice the Practice tab plays. */
export function returnWeekPractice(week: ReturnWeek): PracticeItem {
  return {
    id: NO_CATALOG_ID,
    stage_number: NO_STAGE,
    name: METTA_PRACTICE_NAMES[week.focus],
    description: describe(week),
    instructions: instruct(week.focus),
    default_duration_minutes: METTA_SIT_MINUTES,
    approved: true,
    mode: RETURN_SIT_CONFIG.mode,
    mode_config: RETURN_SIT_CONFIG,
  };
}
