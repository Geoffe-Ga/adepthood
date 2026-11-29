/**
 * A drawn icon (lucide) standing where a single character used to: a close
 * cross, a magnifier, a disclosure chevron, a drag handle.
 *
 * It takes the text style the character was set in and honours all of it. The
 * type half (size, colour) sizes and inks the icon; the box half (width,
 * padding, background, margins) goes on a wrapper the icon is centred in; and
 * the style's line height and text alignment become the wrapper's height and
 * the icon's place within it. A mark therefore keeps the footprint it had as a
 * character, and stays on the type ramp its style names.
 *
 * The icon is decoration: the host control names itself, so assistive
 * technology skips it.
 */
import type { LucideIcon } from 'lucide-react-native';
import React from 'react';
import {
  StyleSheet,
  View,
  type FlexAlignType,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';

import { decorativeHidden } from '@/components/a11yHidden';
import { glyphProps } from '@/components/glyphSize';

/** Style keys that describe type, not a box: they have no meaning on a View. */
const TYPE_KEYS: ReadonlySet<string> = new Set([
  'color',
  'fontFamily',
  'fontSize',
  'fontStyle',
  'fontVariant',
  'fontWeight',
  'includeFontPadding',
  'letterSpacing',
  'lineHeight',
  'textAlign',
  'textAlignVertical',
  'textDecorationColor',
  'textDecorationLine',
  'textDecorationStyle',
  'textShadowColor',
  'textShadowOffset',
  'textShadowRadius',
  'textTransform',
  'userSelect',
  'writingDirection',
]);

/** Where a text alignment puts the icon across its box. */
const ALIGN_ITEMS: Readonly<Record<string, FlexAlignType>> = {
  left: 'flex-start',
  center: 'center',
  right: 'flex-end',
};

/** The box half of a text style, with its line height kept as the box's height. */
function boxStyleOf(textStyle: StyleProp<TextStyle>): ViewStyle {
  const flat = (StyleSheet.flatten(textStyle) ?? {}) as Record<string, unknown>;
  const box: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(flat)) {
    if (!TYPE_KEYS.has(key)) box[key] = value;
  }
  if (typeof flat.lineHeight === 'number' && box.height === undefined) {
    box.minHeight = flat.lineHeight;
  }
  const align = typeof flat.textAlign === 'string' ? ALIGN_ITEMS[flat.textAlign] : undefined;
  return { ...(box as ViewStyle), ...(align === undefined ? null : { alignItems: align }) };
}

export interface GlyphProps {
  icon: LucideIcon;
  /** The style the character was set in; see the module note for how it is read. */
  textStyle: StyleProp<TextStyle>;
  /** Test hook for the wrapper, where the character's own test ID was. */
  testID?: string;
  /** A heavier or lighter line than lucide's own, where the size asks for it. */
  strokeWidth?: number;
}

/** A drawn icon in the footprint of the character it replaced. */
export function Glyph({
  icon: Icon,
  textStyle,
  testID,
  strokeWidth,
}: GlyphProps): React.JSX.Element {
  return (
    <View style={[styles.box, boxStyleOf(textStyle)]} testID={testID}>
      <Icon {...decorativeHidden()} {...glyphProps(textStyle)} strokeWidth={strokeWidth} />
    </View>
  );
}

const styles = StyleSheet.create({
  box: { alignItems: 'center', justifyContent: 'center' },
});
