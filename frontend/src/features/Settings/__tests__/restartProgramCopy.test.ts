/* eslint-env jest */
import { describe, expect, it } from '@jest/globals';

import { ranksOrShames } from '@/features/Map/__tests__/copyIntentRule';
import {
  RESTART_BODY,
  RESTART_COPY_ENTRIES,
  RESTART_DESCRIPTION,
  RESTART_ERROR,
  RESTART_GUARANTEE,
  RESTART_LABEL,
} from '@/features/Settings/restartProgramCopy';

describe('restartProgramCopy (#3954)', () => {
  it('ranks or shames no one: a Restart is a fresh beginning, not a failure', () => {
    expect(RESTART_COPY_ENTRIES.length).toBeGreaterThan(0);
    for (const entry of RESTART_COPY_ENTRIES) {
      expect(ranksOrShames(entry)).toBe(false);
    }
  });

  it('gathers every string the row and its confirm show', () => {
    for (const entry of [RESTART_LABEL, RESTART_DESCRIPTION, RESTART_BODY, RESTART_GUARANTEE]) {
      expect(RESTART_COPY_ENTRIES).toContain(entry);
    }
  });

  it('says it begins at Beige, today', () => {
    expect(RESTART_DESCRIPTION).toMatch(/Beige/);
    expect(RESTART_BODY).toMatch(/today/i);
  });

  it('says plainly what is kept', () => {
    expect(RESTART_GUARANTEE).toMatch(/journal/i);
    expect(RESTART_GUARANTEE).toMatch(/habit/i);
    expect(RESTART_GUARANTEE).toMatch(/reading/i);
    expect(RESTART_GUARANTEE).toMatch(/history/i);
  });

  it('says a failed restart changed nothing', () => {
    expect(RESTART_ERROR).toMatch(/nothing has changed/i);
  });
});
