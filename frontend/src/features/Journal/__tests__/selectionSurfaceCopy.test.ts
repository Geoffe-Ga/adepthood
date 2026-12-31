/* eslint-env jest */
import { describe, it, expect } from '@jest/globals';

import { selectionInstruction } from '../selectionSurfaceCopy';

const NATIVE_INSTRUCTION = 'Touch and hold a passage, then drag to choose it.';

describe('selectionInstruction', () => {
  it('on web never tells a mouse-and-keyboard reader to touch and hold', () => {
    expect(selectionInstruction('web')).not.toMatch(/touch and hold/i);
  });

  it('on web names every desktop way of choosing a passage', () => {
    const instruction = selectionInstruction('web');
    expect(instruction).toMatch(/drag/i);
    expect(instruction).toMatch(/double-click/i);
    expect(instruction).toMatch(/shift/i);
  });

  it.each(['ios', 'android'] as const)('on %s keeps the long-press wording', (platform) => {
    expect(selectionInstruction(platform)).toBe(NATIVE_INSTRUCTION);
  });
});
