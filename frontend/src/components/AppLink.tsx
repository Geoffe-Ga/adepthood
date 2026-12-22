/**
 * The app's one way to draw a link (#3477).
 *
 * On the web, react-native-web gives anything with the link role a tab stop,
 * but leaves Enter to the browser, which only follows a real anchor. So a
 * `TouchableOpacity` with the link role takes focus there and then does
 * nothing. Every link goes through here instead, and
 * `__tests__/wiring/linkPrimitiveGuard.test.ts` keeps it that way:
 *
 * - `AppLink href` leaves the app: a real `<a>` on the web.
 * - `AppLink onPress` moves within it: Enter and Space press it on the web.
 * - `InlineLink` is the second kind for a run of words inside a text.
 *
 * On native both are the plain touchable, or pressable text, they always were.
 */
import React from 'react';
import {
  Platform,
  Text,
  TouchableOpacity,
  View,
  type TextProps,
  type TouchableOpacityProps,
} from 'react-native';

import { webAnchor, webLinkKeys } from './webAria';

import { externalHrefOrNull, openExternalHref } from '@/utils/externalHref';

type LinkBox = Pick<
  TouchableOpacityProps,
  'accessibilityLabel' | 'children' | 'hitSlop' | 'style' | 'testID'
>;

/** A link goes to one place: an address outside the app, or a step within it. */
type LinkTarget = { href: string; onPress?: never } | { href?: never; onPress: () => void };

export type AppLinkProps = LinkBox & LinkTarget;

/**
 * The way out of the app. An address outside the allowed schemes is drawn as
 * words, with no label, test id or hit area: those name a control, and there
 * is none.
 */
function ExternalLink({ href, ...box }: LinkBox & { href: string }): React.JSX.Element {
  const address = externalHrefOrNull(href);
  if (address === null) return <View style={box.style}>{box.children}</View>;
  // On the web the browser follows the anchor; a press handler would open it twice.
  const follow =
    Platform.OS === 'web'
      ? webAnchor<TouchableOpacityProps>(address)
      : { onPress: () => void openExternalHref(address) };
  return <TouchableOpacity {...box} {...follow} accessibilityRole="link" />;
}

/** A link that stands on its own: a row, a line, or a labelled target. */
export function AppLink({ href, onPress, ...box }: AppLinkProps): React.JSX.Element {
  if (href !== undefined) return <ExternalLink {...box} href={href} />;
  return (
    <TouchableOpacity
      {...box}
      {...webLinkKeys<TouchableOpacityProps>()}
      onPress={onPress}
      accessibilityRole="link"
    />
  );
}

/** A link made of words inside a longer text, for a step within the app. */
export function InlineLink(
  props: Omit<TextProps, 'accessibilityRole' | 'role'>,
): React.JSX.Element {
  return <Text {...props} {...webLinkKeys<TextProps>()} accessibilityRole="link" />;
}
