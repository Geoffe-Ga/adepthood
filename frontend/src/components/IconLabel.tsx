/**
 * A line of text with a drawn icon before or after it: "‹ Back", "✓ Read",
 * "Open habits →" -- with the mark drawn (lucide) instead of typed.
 *
 * The icon takes its size and ink from the label's own text style, sits on the
 * label's centre line a word space away, and is decoration: the words (or the
 * host control's accessibility label) carry the meaning, so assistive
 * technology skips the icon.
 */
import type { LucideIcon } from 'lucide-react-native';
import React from 'react';
import {
  StyleSheet,
  Text,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';

import { decorativeHidden } from '@/components/a11yHidden';
import { glyphProps } from '@/components/glyphSize';

/** The space between the icon and its label, in ems of the label: a word space. */
const ICON_GAP_EM = 0.3;

export interface IconLabelProps {
  icon: LucideIcon;
  /** The label's words. */
  children: React.ReactNode;
  /** The label's type; the icon reads its size and colour from it. */
  textStyle: StyleProp<TextStyle>;
  /** Which side of the words the icon sits on. */
  side?: 'leading' | 'trailing';
  /** Extra style for the row (margins, alignment within its parent). */
  style?: StyleProp<ViewStyle>;
  /** Test hook for the label text. */
  testID?: string;
  /** Test hook for the icon. */
  iconTestID?: string;
  numberOfLines?: number;
}

/** A label with a drawn icon on one side of it. */
export function IconLabel({
  icon: Icon,
  children,
  textStyle,
  side = 'leading',
  style,
  testID,
  iconTestID,
  numberOfLines,
}: IconLabelProps): React.JSX.Element {
  const glyph = glyphProps(textStyle);
  const mark = <Icon {...decorativeHidden()} {...glyph} testID={iconTestID} />;
  return (
    <View style={[styles.row, { gap: Math.round(glyph.size * ICON_GAP_EM) }, style]}>
      {side === 'leading' ? mark : null}
      <Text style={[textStyle, styles.label]} testID={testID} numberOfLines={numberOfLines}>
        {children}
      </Text>
      {side === 'trailing' ? mark : null}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: 'row', alignItems: 'center' },
  /** The words may wrap; the icon never shrinks to make room. */
  label: { flexShrink: 1 },
});
