/* eslint-env jest */
/* global describe, test, expect */
import {
  IMPORT_NOTICE_OPEN_LABEL,
  SETTLING_LINE,
  importNoticeDateLabel,
  importNoticeLine,
} from '../seedCopy';

/**
 * #3878: once the queue has drained, the app says plainly that a large import
 * usually takes until tomorrow and that the app can be closed, and the notice
 * the server leaves when the run ends says what happened, in counts and dates.
 */

/** Words that would invent urgency or blame (NORTH-STAR section 6). */
const PRESSURE = /\b(hurry|now!|don't forget|must|failed|sorry|only)\b/i;

describe('the line once the queue has drained', () => {
  test('states the usual wait, that the app can be closed, and where the note will be', () => {
    expect(SETTLING_LINE).toContain('until tomorrow');
    expect(SETTLING_LINE).toContain('usually');
    expect(SETTLING_LINE).toContain('close the app');
    expect(SETTLING_LINE).toContain('Prompts');
    expect(SETTLING_LINE).not.toMatch(PRESSURE);
  });

  test('says "your Corpus", never Creek or vault', () => {
    expect(SETTLING_LINE).toContain('Your Corpus');
    expect(SETTLING_LINE).not.toMatch(/creek|vault/i);
  });
});

describe('the notice a finished run leaves', () => {
  const sentOn = 'November 30';

  test('a done run counts the documents and names the day they were sent', () => {
    expect(importNoticeLine('done', 40, sentOn)).toBe(
      'Your Corpus has worked through the 40 documents you sent on November 30.',
    );
  });

  test('one document reads in the singular', () => {
    expect(importNoticeLine('done', 1, sentOn)).toBe(
      'Your Corpus has worked through the 1 document you sent on November 30.',
    );
  });

  test('a stopped run says so and where to look, without blame', () => {
    const line = importNoticeLine('stopped', 40, sentOn);
    expect(line).toBe(
      'Your Corpus stopped before it finished working through the 40 documents you sent ' +
        'on November 30. Open Your Corpus to see where.',
    );
    expect(line).not.toMatch(PRESSURE);
  });

  test('the action opens Your Corpus', () => {
    expect(IMPORT_NOTICE_OPEN_LABEL).toBe('Open Your Corpus');
  });

  test('the date is the calendar day the run was sent, in words', () => {
    const label = importNoticeDateLabel('2026-11-30T12:00:00+00:00');
    expect(label).toMatch(/November/);
    expect(label).toMatch(/30/);
  });
});
