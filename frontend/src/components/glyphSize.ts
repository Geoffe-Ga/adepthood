/**
 * Sizing a drawn icon (lucide) from the type it sits in.
 *
 * Marks that used to be characters -- a tick, an arrow, a close cross, a
 * magnifier -- took their size and ink from the text style they were set in.
 * A drawn icon is given the same two facts, read back off that style, so a
 * mark keeps the footprint and colour of the character it replaced and stays
 * in step with the type ramp.
 */
import { StyleSheet, type StyleProp, type TextStyle } from 'react-native';

/** React Native's own body size, for a style that names none. */
const DEFAULT_FONT_SIZE = 14;

/** The size and ink a drawn icon wears in place of a character. */
export interface GlyphProps {
  size: number;
  color?: string;
}

/** Read an icon's size and colour off the text style its character was set in. */
export function glyphProps(textStyle: StyleProp<TextStyle>): GlyphProps {
  const flat = StyleSheet.flatten(textStyle) ?? {};
  const size = Math.round(flat.fontSize ?? DEFAULT_FONT_SIZE);
  return typeof flat.color === 'string' ? { size, color: flat.color } : { size };
}
