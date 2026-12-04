/**
 * The Map's Return entry (#3950): the Return chosen on purpose, beside the climb
 * it steps back from.
 *
 * While a Return can begin (the server's post-Blue eligibility, no arc running)
 * it says what one is and offers to begin, through the same
 * ``ReturnConfirmDialog`` the Journal uses. While an arc runs it names the week
 * and focus, and nothing more: pausing and leaving stay on the Journal's arc
 * card and the Settings switch. It is absent otherwise, and while the habits
 * ring is declined. Never gated on a contraction or a set-aside offer — those
 * govern only what the app offers unprompted.
 *
 * At the end of the arc, where Begin again already closes the Map, the entry
 * renders ``inline``: just its begin action, set beside Begin again as the
 * other way to go on, so the end-of-arc invitation keeps its place above a
 * desktop window's fold. Anywhere else it is its own block below the grid.
 */
import React from 'react';
import { Text, View } from 'react-native';

import styles from './Map.styles';

import { Button } from '@/components/Button';
import ReturnConfirmDialog from '@/features/Journal/ReturnConfirmDialog';
import {
  RETURN_MAP_BEGIN,
  RETURN_MAP_BEGIN_A11Y,
  RETURN_MAP_HEADING,
  RETURN_MAP_OPEN_BODY,
} from '@/features/Return/returnModeCopy';
import { useReturnMode, type ReturnMode } from '@/features/Return/useReturnMode';

/** The confirm and any failure line, shared by both layouts. */
const ReturnBeginFollowUp = ({ mode }: { mode: ReturnMode }): React.JSX.Element => (
  <>
    {mode.error === null ? null : (
      <Text
        style={styles.beginAgainBody}
        accessibilityLiveRegion="polite"
        testID="map-return-error"
      >
        {mode.error}
      </Text>
    )}
    <ReturnConfirmDialog
      visible={mode.confirming === 'begin'}
      weeks={mode.weeks}
      onConfirm={() => void mode.confirmBegin()}
      onCancel={mode.cancel}
    />
  </>
);

const ReturnBeginButton = ({ mode }: { mode: ReturnMode }): React.JSX.Element => (
  <Button
    label={RETURN_MAP_BEGIN}
    variant="tertiary"
    onPress={mode.askToBegin}
    disabled={mode.pending}
    testID="map-return-begin"
    accessibilityLabel={RETURN_MAP_BEGIN_A11Y}
  />
);

const ReturnWeekLine = ({ line }: { line: string }): React.JSX.Element => (
  <Text style={styles.beginAgainBody} testID="map-return-week">
    {line}
  </Text>
);

export interface MapReturnEntryProps {
  /** Render only the action, for a row it shares with Begin again. */
  inline?: boolean;
}

const MapReturnEntry = ({ inline = false }: MapReturnEntryProps): React.JSX.Element | null => {
  const mode = useReturnMode();
  if (!mode.shown || (mode.weekLine === null && !mode.canBegin)) return null;
  if (inline) {
    return (
      <View style={styles.beginAgainInline} testID="map-return">
        {mode.weekLine === null ? (
          <ReturnBeginButton mode={mode} />
        ) : (
          <ReturnWeekLine line={mode.weekLine} />
        )}
        <ReturnBeginFollowUp mode={mode} />
      </View>
    );
  }
  return (
    <View style={styles.beginAgain} testID="map-return">
      <Text style={styles.beginAgainHeading} accessibilityRole="header">
        {RETURN_MAP_HEADING}
      </Text>
      {mode.weekLine === null ? (
        <>
          <Text style={styles.beginAgainBody}>{RETURN_MAP_OPEN_BODY}</Text>
          <ReturnBeginButton mode={mode} />
        </>
      ) : (
        <ReturnWeekLine line={mode.weekLine} />
      )}
      <ReturnBeginFollowUp mode={mode} />
    </View>
  );
};

export default MapReturnEntry;
