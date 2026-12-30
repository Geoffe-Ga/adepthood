/**
 * Settings › Choose your depths › Return mode (#3950).
 *
 * The switch shows the Return's own state — on while an arc runs — and moves it
 * only through a confirm: on opens the Return's ``ReturnConfirmDialog`` and
 * begins on accept; off opens ``ReturnLeaveDialog`` and leaves on accept
 * (owner decision: toggle off = leave). Cancelling either changes nothing, and
 * the switch, reading the same ``useMettaReturn`` state as every other Return
 * surface, stays where the server says the Return is.
 *
 * While the Return is not open yet (the server's post-Blue eligibility) the
 * switch is shown shut with a one-line reason rather than hidden, so the depth
 * is discoverable. It is absent while the habits ring is declined, because the
 * Return is a way back into habits.
 */
import React from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { SettingsSwitch } from './shared/SettingsSwitch';

import { ink, rhythm, surface, touchTarget, type as typeRamp } from '@/design/tokens';
import ReturnConfirmDialog from '@/features/Journal/ReturnConfirmDialog';
import ReturnLeaveDialog from '@/features/Return/ReturnLeaveDialog';
import {
  RETURN_MODE_CLOSED_CAPTION,
  RETURN_MODE_LABEL,
  RETURN_MODE_OPEN_CAPTION,
} from '@/features/Return/returnModeCopy';
import { useReturnMode, type ReturnMode } from '@/features/Return/useReturnMode';

function caption(mode: ReturnMode): string {
  if (mode.weekLine !== null) return mode.weekLine;
  return mode.eligible ? RETURN_MODE_OPEN_CAPTION : RETURN_MODE_CLOSED_CAPTION;
}

/** The two confirms the switch moves through: begin on the way on, leave on the way off. */
const ReturnModeConfirms = ({ mode }: { mode: ReturnMode }): React.JSX.Element => (
  <>
    <ReturnConfirmDialog
      visible={mode.confirming === 'begin'}
      weeks={mode.weeks}
      onConfirm={() => void mode.confirmBegin()}
      onCancel={mode.cancel}
    />
    <ReturnLeaveDialog
      visible={mode.confirming === 'leave'}
      weekLine={mode.weekLine}
      pending={mode.pending}
      onConfirm={() => void mode.confirmLeave()}
      onCancel={mode.cancel}
    />
  </>
);

const ReturnModeRow = (): React.JSX.Element | null => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const mode = useReturnMode();
  if (!mode.shown) return null;
  const on = mode.arc !== null;
  const shut = mode.pending || (!on && !mode.canBegin);
  const line = caption(mode);
  return (
    <View testID="return-mode-row">
      <View style={styles.row}>
        <View style={styles.rowCopy}>
          <Text style={[t.body, styles.label]}>{RETURN_MODE_LABEL}</Text>
          <Text style={[t.caption, styles.caption]} testID="return-mode-caption">
            {line}
          </Text>
        </View>
        <SettingsSwitch
          testID="return-mode-toggle"
          accessibilityLabel={RETURN_MODE_LABEL}
          accessibilityHint={line}
          accessibilityState={{ checked: on, disabled: shut }}
          value={on}
          disabled={shut}
          onValueChange={(next) => (next ? mode.askToBegin() : mode.askToLeave())}
        />
      </View>
      {mode.error === null ? null : (
        <Text
          style={[t.caption, styles.error]}
          accessibilityLiveRegion="polite"
          testID="return-mode-error"
        >
          {mode.error}
        </Text>
      )}
      <ReturnModeConfirms mode={mode} />
    </View>
  );
};

const styles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: touchTarget.minimum,
    paddingVertical: rhythm.blockGap,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: surface.hairline,
  },
  rowCopy: {
    flex: 1,
    minWidth: 0,
    paddingRight: rhythm.blockGap,
  },
  label: {
    color: ink.primary,
  },
  caption: {
    color: ink.soft,
    marginTop: rhythm.blockGap / 3,
  },
  error: {
    color: ink.soft,
    paddingTop: rhythm.blockGap / 2,
  },
});

export default ReturnModeRow;
