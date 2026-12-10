/* eslint-env jest */
import { describe, it, expect } from '@jest/globals';

import {
  RETURN_LEAVE_BODY,
  RETURN_LEAVE_GUARANTEE,
  RETURN_MODE_CLOSED_CAPTION,
  RETURN_MODE_COPY_ENTRIES,
  returnModeWeekLine,
} from '../returnModeCopy';

import { ranksOrShames } from '@/features/Map/__tests__/copyIntentRule';

describe('returnModeCopy (#3950)', () => {
  it('no entry ranks or shames the person', () => {
    expect(RETURN_MODE_COPY_ENTRIES.length).toBeGreaterThan(0);
    for (const entry of RETURN_MODE_COPY_ENTRIES) expect(ranksOrShames(entry)).toBe(false);
  });

  it('no entry pushes with urgency or loss-aversion', () => {
    for (const entry of RETURN_MODE_COPY_ENTRIES) {
      expect(entry).not.toMatch(
        /don't miss|hurry|last chance|streak|you'll lose|before it's too late/i,
      );
    }
  });

  it('the leave confirm names what ends and what it never touches', () => {
    expect(RETURN_LEAVE_BODY).toMatch(/weeks/);
    expect(RETURN_LEAVE_BODY).toMatch(/week 1/);
    expect(RETURN_LEAVE_GUARANTEE).toMatch(/stage stays/);
  });

  it('says why the switch is shut in one line', () => {
    expect(RETURN_MODE_CLOSED_CAPTION).toMatch(/Blue/);
    expect(RETURN_MODE_CLOSED_CAPTION.split('\n')).toHaveLength(1);
  });

  it("names the running arc's week, focus title and rest", () => {
    expect(returnModeWeekLine(2, 'Someone who has held you', false)).toBe(
      'Week 2 · Someone who has held you',
    );
    expect(returnModeWeekLine(3, null, false)).toBe('Week 3');
    expect(returnModeWeekLine(1, 'Coming home to steady ground', true)).toBe(
      'Week 1 · Coming home to steady ground · paused',
    );
  });
});
