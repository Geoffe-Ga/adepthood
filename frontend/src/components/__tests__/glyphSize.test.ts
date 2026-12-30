import { describe, expect, it } from '@jest/globals';

import { glyphProps } from '../glyphSize';

/** React Native's own body size, which an unsized style falls back to. */
const BODY_SIZE = 14;

describe('glyphProps', () => {
  it("reads an icon's size and ink off the text style", () => {
    expect(glyphProps({ fontSize: 20, color: '#123456' })).toEqual({ size: 20, color: '#123456' });
  });

  it('falls back to the body size when the style names none', () => {
    expect(glyphProps({ color: 'red' })).toEqual({ size: BODY_SIZE, color: 'red' });
  });

  it('names no colour when the style names none, so the icon keeps its own', () => {
    expect(glyphProps({ fontSize: 18 })).not.toHaveProperty('color');
  });

  it('rounds a fractional size to whole pixels', () => {
    expect(glyphProps({ fontSize: 13.6 }).size).toBe(14);
    expect(glyphProps({ fontSize: 13.4 }).size).toBe(13);
  });

  it('flattens an array style, the later entry winning', () => {
    expect(glyphProps([{ fontSize: 12, color: 'red' }, null, { fontSize: 16 }])).toEqual({
      size: 16,
      color: 'red',
    });
  });

  it('answers the default for no style at all', () => {
    expect(glyphProps(undefined)).toEqual({ size: BODY_SIZE });
  });
});
