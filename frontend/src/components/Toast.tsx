import {
  CircleCheck,
  Medal,
  Pointer,
  Sparkles,
  Star,
  Target,
  TriangleAlert,
  WifiOff,
  type LucideIcon,
} from 'lucide-react-native';
import React, { useEffect, useRef } from 'react';
import { Animated, StyleSheet, Text, View } from 'react-native';

import { colors, dialogColumn, radius, shadows, SPACING } from '../design/tokens';

import { decorativeHidden } from './a11yHidden';

/**
 * The marks a toast can lead with, by what they mean. A caller names the
 * meaning; this file owns the drawing, so the services that raise toasts carry
 * no icon library (and stay loadable outside the bundler).
 */
export const TOAST_ICONS = {
  /** A logged check-in that crossed no goal. */
  logged: CircleCheck,
  /** The Low, Clear and Stretch Goals, in rising order. */
  'goal-low': Medal,
  'goal-clear': Target,
  'goal-stretch': Star,
  /** Something did not save. */
  warning: TriangleAlert,
  /** Saved on this device, waiting for a connection. */
  offline: WifiOff,
  /** An invitation, such as a sample tile. */
  invitation: Sparkles,
  /** A pointer to where to tap next. */
  hint: Pointer,
} as const satisfies Record<string, LucideIcon>;

/** The name of a toast's leading mark. */
export type ToastIcon = keyof typeof TOAST_ICONS;

/** Side of a toast's leading icon, in dp. */
const TOAST_ICON_SIZE = 24;

export interface ToastConfig {
  message: string;
  icon?: ToastIcon;
  color?: string;
  duration?: number;
}

interface ToastProps extends ToastConfig {
  onDismiss: () => void;
}

const DEFAULT_DURATION_MS = 3000;
const ANIMATION_DURATION_MS = 300;
const SLIDE_DISTANCE = -80;

const buildAnimation = (
  opacity: Animated.Value,
  translateY: Animated.Value,
  toOpacity: number,
  toTranslateY: number,
) =>
  Animated.parallel([
    Animated.timing(opacity, {
      toValue: toOpacity,
      duration: ANIMATION_DURATION_MS,
      useNativeDriver: true,
    }),
    Animated.timing(translateY, {
      toValue: toTranslateY,
      duration: ANIMATION_DURATION_MS,
      useNativeDriver: true,
    }),
  ]);

const scheduleExit = (
  fadeOut: Animated.CompositeAnimation,
  onDismiss: () => void,
  delayMs: number,
): ReturnType<typeof setTimeout> => setTimeout(() => fadeOut.start(onDismiss), delayMs);

function useToastAnimation(duration: number | undefined, onDismiss: () => void) {
  const opacity = useRef(new Animated.Value(0)).current;
  const translateY = useRef(new Animated.Value(SLIDE_DISTANCE)).current;

  useEffect(() => {
    const fadeIn = buildAnimation(opacity, translateY, 1, 0);
    const fadeOut = buildAnimation(opacity, translateY, 0, SLIDE_DISTANCE);
    let timeout: ReturnType<typeof setTimeout>;

    fadeIn.start(() => {
      timeout = scheduleExit(fadeOut, onDismiss, duration ?? DEFAULT_DURATION_MS);
    });

    return () => clearTimeout(timeout);
  }, [opacity, translateY, duration, onDismiss]);

  return { opacity, translateY };
}

/** A toast's leading mark: in the toast's own accent when it has one, else in body ink. */
const ToastGlyph = ({ icon, color }: { icon: ToastIcon; color: string }): React.JSX.Element => {
  const Icon = TOAST_ICONS[icon];
  return <Icon {...decorativeHidden()} color={color} size={TOAST_ICON_SIZE} />;
};

export default function Toast({ message, icon, color, duration, onDismiss }: ToastProps) {
  const { opacity, translateY } = useToastAnimation(duration, onDismiss);
  const borderColor = color ?? colors.tier.default;

  return (
    <Animated.View
      testID="toast-container"
      // BUG-FE-UI-104: announce toasts to screen readers as the
      // container appears.  ``polite`` (vs. ``assertive``) lets the
      // current utterance finish so the toast does not interrupt
      // critical flow speech; ``alert`` semantics give VoiceOver /
      // TalkBack the right cue category.
      accessibilityLiveRegion="polite"
      accessibilityRole="alert"
      accessibilityLabel={message}
      style={[
        styles.container,
        { opacity, transform: [{ translateY }], borderLeftColor: borderColor },
      ]}
    >
      {icon ? (
        <View style={styles.icon} testID="toast-icon">
          <ToastGlyph icon={icon} color={color ?? colors.text.primary} />
        </View>
      ) : null}
      <View style={styles.content}>
        <Text style={styles.message} testID="toast-message">
          {message}
        </Text>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  container: {
    ...dialogColumn,
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: SPACING.sm,
    paddingVertical: SPACING.md,
    paddingHorizontal: SPACING.lg,
    backgroundColor: colors.background.card,
    borderRadius: radius.md,
    borderLeftWidth: 4,
    ...shadows.medium,
  },
  icon: {
    marginRight: SPACING.md,
  },
  content: {
    flex: 1,
  },
  message: {
    color: colors.text.primary,
    fontSize: 14,
    fontWeight: '500',
  },
});
