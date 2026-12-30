import { describe, expect, it } from '@jest/globals';
import { render } from '@testing-library/react-native';
import { Check } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, Text, View, type ViewStyle } from 'react-native';

import { IconLabel, type IconLabelProps } from '../IconLabel';

const TEXT_STYLE = { fontSize: 20, color: 'red' };

const renderLabel = (props: Partial<IconLabelProps> = {}) => {
  const screen = render(
    <IconLabel icon={Check} textStyle={TEXT_STYLE} testID="words" {...props}>
      Read
    </IconLabel>,
  );
  const row = screen.UNSAFE_getAllByType(View)[0]!;
  return { screen, row, rowStyle: StyleSheet.flatten(row.props.style) as ViewStyle };
};

/** Whether the icon comes before the words in reading order. */
const iconLeads = ({ screen, row }: ReturnType<typeof renderLabel>): boolean => {
  const icon = screen.UNSAFE_getByType(Check);
  const words = screen.UNSAFE_getByType(Text);
  const parts = row.findAll((node: unknown) => node === icon || node === words);
  return parts[0] === icon;
};

describe('IconLabel', () => {
  it('draws the icon before the words unless told otherwise', () => {
    expect(iconLeads(renderLabel())).toBe(true);
    expect(iconLeads(renderLabel({ side: 'leading' }))).toBe(true);
  });

  it('draws a trailing icon after the words', () => {
    expect(iconLeads(renderLabel({ side: 'trailing' }))).toBe(false);
  });

  it.each([
    [20, 6],
    [14, 4],
  ])('spaces %ipx words a word space (%ipx) from the icon', (fontSize, gap) => {
    expect(renderLabel({ textStyle: { fontSize } }).rowStyle.gap).toBe(gap);
  });

  it('merges the caller style onto the row', () => {
    const { rowStyle } = renderLabel({ style: { marginTop: 12 } });
    expect(rowStyle).toMatchObject({ flexDirection: 'row', alignItems: 'center', marginTop: 12 });
  });

  it('puts the words, their type, the line limit and the test hook on the text', () => {
    const { screen } = renderLabel({ numberOfLines: 2 });
    const words = screen.getByTestId('words');
    expect(words).toHaveTextContent('Read');
    expect(words.props.numberOfLines).toBe(2);
    expect(StyleSheet.flatten(words.props.style)).toMatchObject(TEXT_STYLE);
  });

  it('sizes and inks the icon like the words, names it for tests and hides it from readers', () => {
    const { screen } = renderLabel({ iconTestID: 'tick' });
    expect(screen.UNSAFE_getByType(Check).props).toMatchObject({
      size: TEXT_STYLE.fontSize,
      color: TEXT_STYLE.color,
      testID: 'tick',
      'aria-hidden': true,
    });
  });
});
