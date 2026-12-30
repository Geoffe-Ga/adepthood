/* eslint-env jest */
import { describe, it, expect } from '@jest/globals';

import {
  RETURN_COMPLETE_HEADING,
  RETURN_COPY_ENTRIES,
  RETURN_OFFER_BODY,
  RETURN_TRIAGE_HEADING,
  RETURN_TRIAGE_BODY,
  RETURN_TRIAGE_DONE,
  RETURN_TRIAGE_DEFER,
  RETURN_TRIAGE_EMPTY,
  RETURN_TRIAGE_LOAD_ERROR,
  RETURN_TRIAGE_SAVE_ERROR,
  RETURN_TRIAGE_LEGEND,
  RETURN_RESCORE_BODY,
  buildReturnRescoreWaiting,
  buildReturnTriageChoiceA11y,
  RETURN_RECOMMIT_HEADING,
  RETURN_RECOMMIT_BODY,
  RETURN_RECOMMIT_ACTION,
  buildReturnRecommitA11y,
  RETURN_CONFIRM_BODY,
  RETURN_CONFIRM_CANCEL,
  RETURN_CONFIRM_CANCEL_A11Y,
  RETURN_CONFIRM_GUARANTEE,
  RETURN_CONFIRM_HEADING,
  RETURN_CONFIRM_SCRIM_A11Y,
  RETURN_DISMISS_ERROR,
  RETURN_START_ERROR,
  buildReturnConfirmWeekLine,
  RETURN_COMPLETE_BODY,
  RETURN_RELAUNCH,
  RETURN_RELAUNCH_A11Y,
  RETURN_RELAUNCH_BODY,
  RETURN_RELAUNCH_CANCEL,
  RETURN_RELAUNCH_CANCEL_A11Y,
  RETURN_RELAUNCH_CONFIRM,
  RETURN_RELAUNCH_CONFIRM_A11Y,
  RETURN_RELAUNCH_ERROR,
  RETURN_RELAUNCH_GUARANTEE,
  RETURN_RELAUNCH_HEADING,
  RETURN_RELAUNCH_SCRIM_A11Y,
} from '../returnCopy';

import { ranksOrShames } from '@/features/Map/__tests__/copyIntentRule';

describe('returnCopy — balance-not-altitude intent rule', () => {
  it('exposes at least one copy entry to sweep', () => {
    expect(RETURN_COPY_ENTRIES.length).toBeGreaterThan(0);
  });

  it('no RETURN_COPY_ENTRIES entry ranks or shames the person', () => {
    for (const entry of RETURN_COPY_ENTRIES) {
      expect(ranksOrShames(entry)).toBe(false);
    }
  });

  it('includes the warm completion heading in RETURN_COPY_ENTRIES', () => {
    expect(RETURN_COPY_ENTRIES).toContain(RETURN_COMPLETE_HEADING);
  });

  it('expresses the Beige orientation of security and stability in the offer body', () => {
    expect(RETURN_OFFER_BODY).toMatch(/stead|ground|secur|stabil/i);
  });
});

describe('returnCopy — let-go and re-commit additions', () => {
  const newStaticEntries: readonly string[] = [
    RETURN_TRIAGE_HEADING,
    RETURN_TRIAGE_BODY,
    RETURN_TRIAGE_DONE,
    RETURN_TRIAGE_DEFER,
    RETURN_TRIAGE_EMPTY,
    RETURN_TRIAGE_LOAD_ERROR,
    RETURN_TRIAGE_SAVE_ERROR,
    RETURN_RECOMMIT_HEADING,
    RETURN_RECOMMIT_BODY,
    RETURN_RECOMMIT_ACTION,
  ];

  it('the load-error line is distinct from the empty-state line', () => {
    expect(RETURN_TRIAGE_LOAD_ERROR).not.toBe(RETURN_TRIAGE_EMPTY);
    expect(ranksOrShames(RETURN_TRIAGE_LOAD_ERROR)).toBe(false);
  });

  it('the save-error line says nothing changed (#3953)', () => {
    expect(RETURN_TRIAGE_SAVE_ERROR).toMatch(/nothing has changed/i);
  });

  it('every new let-go and re-commit string is appended to RETURN_COPY_ENTRIES', () => {
    for (const entry of newStaticEntries) {
      expect(RETURN_COPY_ENTRIES).toContain(entry);
    }
  });

  it('no RETURN_COPY_ENTRIES entry uses failure, demotion, or ranking language', () => {
    for (const entry of RETURN_COPY_ENTRIES) {
      expect(entry).not.toMatch(/fail(ed|ure)?/i);
      expect(entry).not.toMatch(/demoted/i);
      expect(entry).not.toMatch(/fell behind/i);
      expect(entry).not.toMatch(/\bbehind\b/i);
      expect(entry).not.toMatch(/\blost\b/i);
      expect(entry).not.toMatch(/gave up/i);
    }
  });

  it('the triage body frames the choice as tending the foundation, not failing', () => {
    expect(RETURN_TRIAGE_BODY).toMatch(/tend|foundation/i);
  });

  it('the legend says letting go keeps the history (soft archive, #3953)', () => {
    expect(RETURN_TRIAGE_LEGEND).toMatch(/history stays/i);
    expect(RETURN_TRIAGE_LEGEND).toMatch(/program reaches it again/i);
  });

  it.each(['keep', 'lock', 'letGo', 'rescore'] as const)(
    'the %s choice label names the habit and stays warm',
    (choice) => {
      const label = buildReturnTriageChoiceA11y('Morning pages', choice);
      expect(label).toContain('Morning pages');
      expect(ranksOrShames(label)).toBe(false);
      expect(label).not.toMatch(/fail(ed|ure)?/i);
    },
  );

  it('the re-weigh notice counts one habit and many in plain words', () => {
    expect(buildReturnRescoreWaiting(1)).toMatch(/^One habit is/);
    expect(buildReturnRescoreWaiting(3)).toMatch(/^3 habits are/);
    expect(ranksOrShames(RETURN_RESCORE_BODY)).toBe(false);
  });

  it('the per-habit re-commit label names the habit and offers to take it up again', () => {
    const label = buildReturnRecommitA11y('Morning pages');
    expect(label).toContain('Morning pages');
    expect(label).toMatch(/take it up again/i);
    expect(ranksOrShames(label)).toBe(false);
  });
});

describe('returnCopy — the Return confirmation informs without pressing', () => {
  const confirmEntries: readonly string[] = [
    RETURN_CONFIRM_HEADING,
    RETURN_CONFIRM_BODY,
    RETURN_CONFIRM_GUARANTEE,
    RETURN_CONFIRM_CANCEL,
    RETURN_CONFIRM_CANCEL_A11Y,
    RETURN_CONFIRM_SCRIM_A11Y,
    RETURN_START_ERROR,
    RETURN_DISMISS_ERROR,
  ];

  it('every confirmation string is appended to RETURN_COPY_ENTRIES', () => {
    for (const entry of confirmEntries) {
      expect(RETURN_COPY_ENTRIES).toContain(entry);
    }
  });

  it('no confirmation string presses with urgency, scarcity, or streaks', () => {
    for (const entry of confirmEntries) {
      expect(ranksOrShames(entry)).toBe(false);
      expect(entry).not.toMatch(/streak|hurry|last chance|expires|only .* left/i);
    }
  });

  it('the guarantee names the ways out: pause, set down, and nothing undone', () => {
    expect(RETURN_CONFIRM_GUARANTEE).toMatch(/pause/i);
    expect(RETURN_CONFIRM_GUARANTEE).toMatch(/set it down/i);
    expect(RETURN_CONFIRM_GUARANTEE).toMatch(/undone/i);
    expect(RETURN_CONFIRM_GUARANTEE).toMatch(/never required/i);
  });

  it('the body says the material shape of the arc: five weeks, one focus each', () => {
    expect(RETURN_CONFIRM_BODY).toMatch(/five weeks/i);
    expect(RETURN_CONFIRM_BODY).toMatch(/each week/i);
  });

  it("a week line carries the server's own ordinal and title, inventing neither", () => {
    expect(buildReturnConfirmWeekLine(3, 'A face you barely know')).toBe(
      '3. A face you barely know',
    );
  });

  it('the two failure lines are distinct and neither blames the person', () => {
    expect(RETURN_START_ERROR).not.toBe(RETURN_DISMISS_ERROR);
    expect(RETURN_START_ERROR).toMatch(/nothing has changed/i);
    expect(RETURN_DISMISS_ERROR).toMatch(/set aside/i);
    expect(ranksOrShames(RETURN_START_ERROR)).toBe(false);
    expect(ranksOrShames(RETURN_DISMISS_ERROR)).toBe(false);
  });
});

describe('returnCopy — begin again at Beige (#3952)', () => {
  const relaunchEntries: readonly string[] = [
    RETURN_RELAUNCH,
    RETURN_RELAUNCH_A11Y,
    RETURN_RELAUNCH_HEADING,
    RETURN_RELAUNCH_BODY,
    RETURN_RELAUNCH_GUARANTEE,
    RETURN_RELAUNCH_CONFIRM,
    RETURN_RELAUNCH_CONFIRM_A11Y,
    RETURN_RELAUNCH_CANCEL,
    RETURN_RELAUNCH_CANCEL_A11Y,
    RETURN_RELAUNCH_SCRIM_A11Y,
    RETURN_RELAUNCH_ERROR,
  ];

  it('gathers every relaunch string for the sweep', () => {
    for (const entry of relaunchEntries) {
      expect(RETURN_COPY_ENTRIES).toContain(entry);
    }
  });

  it('names Beige on the affordance and the question', () => {
    expect(RETURN_RELAUNCH).toMatch(/Beige/);
    expect(RETURN_RELAUNCH_HEADING).toMatch(/Beige/);
  });

  it('says the relaunch stays in this cycle and starts today', () => {
    expect(RETURN_RELAUNCH_BODY).toMatch(/same cycle/i);
    expect(RETURN_RELAUNCH_BODY).toMatch(/today/i);
  });

  it('promises readings, habits and journal are kept', () => {
    expect(RETURN_RELAUNCH_GUARANTEE).toMatch(/reading/i);
    expect(RETURN_RELAUNCH_GUARANTEE).toMatch(/habit/i);
    expect(RETURN_RELAUNCH_GUARANTEE).toMatch(/journal/i);
  });

  it('says a failed relaunch changed nothing', () => {
    expect(RETURN_RELAUNCH_ERROR).toMatch(/nothing has changed/i);
  });

  it('the completion body offers both ways on, beginning again or setting it down', () => {
    expect(RETURN_COMPLETE_BODY).toMatch(/begin again/i);
    expect(RETURN_COMPLETE_BODY).toMatch(/set .*down/i);
  });
});
