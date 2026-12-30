/**
 * The Map's Return entry (#3950): the Return chosen on purpose, a row of the
 * Map's side drawer directly under Stats and progress, with its own hand-heart
 * icon and a one-line caption.
 *
 * While a Return can begin (the server's post-Blue eligibility, no arc running)
 * the row offers to begin, and its caption says what a Return is; beginning
 * goes through the same ``ReturnConfirmDialog`` the Journal uses, shown over
 * the open drawer. While an arc runs, the row names the week and focus and
 * nothing more: pausing and leaving stay on the Journal's arc card and the
 * Settings switch. It is absent otherwise, and while the habits ring is
 * declined. Never gated on a contraction or a set-aside offer — those govern
 * only what the app offers unprompted.
 */
import { HandHeart } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, Text, View, useWindowDimensions } from 'react-native';

import { DrawerItem } from '@/components/drawer';
import { SPACING, accent, ink, type } from '@/design/tokens';
import ReturnConfirmDialog from '@/features/Journal/ReturnConfirmDialog';
import {
  RETURN_MAP_BEGIN,
  RETURN_MAP_BEGIN_A11Y,
  RETURN_MAP_HEADING,
  RETURN_MAP_OPEN_BODY,
} from '@/features/Return/returnModeCopy';
import { useReturnMode, type ReturnMode } from '@/features/Return/useReturnMode';

/** Lucide glyph size, matching the drawer's other rows. */
const ICON_SIZE = 20;

const ReturnIcon = (): React.JSX.Element => (
  <View testID="map-return-icon">
    <HandHeart size={ICON_SIZE} color={accent.primary} />
  </View>
);

interface CaptionProps {
  text: string;
  testID?: string;
  /** Speak the line when it appears, without taking focus: for news, not description. */
  announce?: boolean;
}

/** A line under the row's label, set in from the icon so it aligns with the label. */
const Caption = ({ text, testID, announce = false }: CaptionProps): React.JSX.Element => {
  const { width } = useWindowDimensions();
  return (
    <Text
      style={[type(width).caption, styles.caption]}
      accessibilityLiveRegion={announce ? 'polite' : undefined}
      testID={testID}
    >
      {text}
    </Text>
  );
};

/** The confirm and any failure line. */
const ReturnBeginFollowUp = ({ mode }: { mode: ReturnMode }): React.JSX.Element => (
  <>
    {mode.error === null ? null : <Caption text={mode.error} announce testID="map-return-error" />}
    <ReturnConfirmDialog
      visible={mode.confirming === 'begin'}
      weeks={mode.weeks}
      onConfirm={() => void mode.confirmBegin()}
      onCancel={mode.cancel}
    />
  </>
);

/** A Return that can begin: the begin row, and what a Return is beneath it. */
const ReturnBeginRow = ({ mode }: { mode: ReturnMode }): React.JSX.Element => (
  <>
    <DrawerItem
      label={RETURN_MAP_BEGIN}
      icon={<ReturnIcon />}
      onPress={mode.askToBegin}
      testID="map-return-begin"
      accessibilityLabel={RETURN_MAP_BEGIN_A11Y}
    />
    <Caption text={RETURN_MAP_OPEN_BODY} />
  </>
);

/** A running arc: the Return's heading and where in it you are. */
const ReturnRunningRow = ({ line }: { line: string }): React.JSX.Element => {
  const { width } = useWindowDimensions();
  return (
    <>
      <View style={styles.heading}>
        <ReturnIcon />
        <Text style={[type(width).body, styles.label]} accessibilityRole="header">
          {RETURN_MAP_HEADING}
        </Text>
      </View>
      <Caption text={line} testID="map-return-week" />
    </>
  );
};

const MapReturnEntry = (): React.JSX.Element | null => {
  const mode = useReturnMode();
  if (!mode.shown || (mode.weekLine === null && !mode.canBegin)) return null;
  return (
    <View style={styles.entry} testID="map-return">
      {mode.weekLine === null ? (
        <ReturnBeginRow mode={mode} />
      ) : (
        <ReturnRunningRow line={mode.weekLine} />
      )}
      <ReturnBeginFollowUp mode={mode} />
    </View>
  );
};

const styles = StyleSheet.create({
  entry: {
    marginBottom: SPACING.sm,
  },
  heading: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.md,
    minHeight: ICON_SIZE + SPACING.md,
  },
  label: {
    color: ink.primary,
  },
  caption: {
    color: ink.muted,
    marginLeft: ICON_SIZE + SPACING.md,
  },
});

export default MapReturnEntry;
