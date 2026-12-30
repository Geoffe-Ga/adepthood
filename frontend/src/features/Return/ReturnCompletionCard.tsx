/**
 * ``ReturnCompletionCard`` — the warm close of a finished Return arc: all five
 * foci met, self through all beings. A quiet, reflective set-down rather than a
 * reward or rank. Two ways on: ``begin again at Beige`` (#3952), which the caller
 * confirms before the course moves, and ``set it down``, which leaves the stage
 * where it is. Presentational + reduced-motion-safe; tokens only. Reads as a
 * softer sibling of ``ReturnArcCard``.
 */
import React from 'react';
import { Animated, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import {
  RETURN_ARC_LEAVE,
  RETURN_ARC_LEAVE_A11Y,
  RETURN_COMPLETE_BODY,
  RETURN_COMPLETE_HEADING,
  RETURN_RELAUNCH,
  RETURN_RELAUNCH_A11Y,
} from './returnCopy';
import ReturnRecommitSection from './ReturnRecommitSection';

import type { ReleasedHabit } from '@/api';
import {
  BORDER_RADIUS,
  SPACING,
  colors,
  editorialType,
  paperShadow,
  spacing,
  touchTarget,
} from '@/design/tokens';
import { usePressScale } from '@/hooks/usePressScale';
import { useReducedMotion } from '@/hooks/useReducedMotion';

export interface ReturnCompletionCardProps {
  onLeave: () => void;
  /** Ask to begin this cycle again at Beige; the caller confirms first. */
  onRelaunch: () => void;
  releasedHabits?: ReleasedHabit[];
  onRecommit?: (_habitId: number) => void;
}

function ReturnCompletionCard({
  onLeave,
  onRelaunch,
  releasedHabits = [],
  onRecommit,
}: ReturnCompletionCardProps): React.JSX.Element {
  const press = usePressScale(useReducedMotion());
  const handleRecommit = onRecommit ?? (() => undefined);
  return (
    <Animated.View style={{ transform: [{ scale: press.scale }] }}>
      <View style={styles.card} testID="return-completion-card">
        <Text style={styles.heading} accessibilityRole="header">
          {RETURN_COMPLETE_HEADING}
        </Text>
        <Text style={styles.body}>{RETURN_COMPLETE_BODY}</Text>
        <ReturnRecommitSection releasedHabits={releasedHabits} onRecommit={handleRecommit} />
        <View style={styles.actions}>
          <TouchableOpacity
            style={styles.relaunch}
            onPress={onRelaunch}
            onPressIn={press.onPressIn}
            onPressOut={press.onPressOut}
            accessibilityRole="button"
            accessibilityLabel={RETURN_RELAUNCH_A11Y}
            testID="return-completion-relaunch"
          >
            <Text style={styles.relaunchText} testID="return-completion-relaunch-label">
              {RETURN_RELAUNCH}
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={styles.leave}
            onPress={onLeave}
            onPressIn={press.onPressIn}
            onPressOut={press.onPressOut}
            accessibilityRole="button"
            accessibilityLabel={RETURN_ARC_LEAVE_A11Y}
            testID="return-completion-leave"
          >
            <Text style={styles.leaveText}>{RETURN_ARC_LEAVE}</Text>
          </TouchableOpacity>
        </View>
      </View>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  card: {
    padding: SPACING.md,
    borderRadius: BORDER_RADIUS.md,
    backgroundColor: colors.paper.background,
    borderLeftWidth: 3,
    borderLeftColor: colors.tier.low,
    ...paperShadow.card,
  },
  heading: {
    ...editorialType.heading,
    color: colors.paper.ink,
  },
  body: {
    ...editorialType.marginNote,
    color: colors.paper.ink,
    marginTop: spacing(1),
  },
  // Wraps on a narrow phone rather than squeezing either label.
  actions: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignItems: 'center',
    gap: spacing(1),
    marginTop: spacing(1.5),
  },
  // The same lit action as the offer's accept: the way on is the bright one.
  relaunch: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    borderRadius: BORDER_RADIUS.sm,
    backgroundColor: colors.tier.clear,
    alignItems: 'center',
    justifyContent: 'center',
  },
  relaunchText: {
    ...editorialType.action,
    color: colors.paper.background,
  },
  leave: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    borderRadius: BORDER_RADIUS.sm,
    alignItems: 'center',
    justifyContent: 'center',
  },
  leaveText: {
    ...editorialType.action,
    color: colors.paper.inkSoft,
  },
});

export default ReturnCompletionCard;
