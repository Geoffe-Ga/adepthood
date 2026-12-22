import { describe, expect, it } from '@jest/globals';
import { render } from '@testing-library/react-native';
import { X } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, type TextStyle, type ViewStyle } from 'react-native';

import { Glyph } from '../Glyph';

const boxOf = (textStyle: TextStyle): ViewStyle => {
  const { getByTestId } = render(<Glyph icon={X} textStyle={textStyle} testID="mark" />);
  return StyleSheet.flatten(getByTestId('mark').props.style) as ViewStyle;
};

describe('Glyph', () => {
  it('keeps type keys off the wrapper, where they mean nothing', () => {
    const box = boxOf({
      fontSize: 20,
      color: 'red',
      fontWeight: '700',
      textAlign: 'left',
      lineHeight: 24,
    });
    for (const key of ['fontSize', 'color', 'fontWeight', 'textAlign', 'lineHeight']) {
      expect(box).not.toHaveProperty(key);
    }
  });

  it('puts box keys on the wrapper', () => {
    const boxStyle = { width: 32, marginRight: 8, backgroundColor: 'blue', borderRadius: 4 };
    expect(boxOf({ ...boxStyle, fontSize: 20 })).toMatchObject(boxStyle);
  });

  it("stands as tall as the character's line", () => {
    expect(boxOf({ lineHeight: 24 }).minHeight).toBe(24);
  });

  it('lets an explicit height win over the line height', () => {
    const box = boxOf({ lineHeight: 24, height: 44 });
    expect(box.height).toBe(44);
    expect(box).not.toHaveProperty('minHeight');
  });

  it.each<[TextStyle['textAlign'], ViewStyle['alignItems']]>([
    ['left', 'flex-start'],
    ['center', 'center'],
    ['right', 'flex-end'],
  ])('places the icon where %s-aligned text sat', (textAlign, alignItems) => {
    expect(boxOf({ textAlign }).alignItems).toBe(alignItems);
  });

  it.each(['justify', 'auto'] as const)('keeps the icon centred for %s', (textAlign) => {
    expect(boxOf({ textAlign }).alignItems).toBe('center');
  });

  it('sizes and inks the icon from the text style and forwards its line weight', () => {
    const { UNSAFE_getByType } = render(
      <Glyph icon={X} textStyle={{ fontSize: 22, color: 'red' }} strokeWidth={3} />,
    );
    expect(UNSAFE_getByType(X).props).toMatchObject({ size: 22, color: 'red', strokeWidth: 3 });
  });

  it('hides the icon from assistive technology', () => {
    const { UNSAFE_getByType } = render(<Glyph icon={X} textStyle={{}} />);
    expect(UNSAFE_getByType(X).props['aria-hidden']).toBe(true);
  });
});
