import React from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { SETTINGS_ROW_TEXT_INSET } from './SettingsRow';

import { colors, rhythm, surface, type as typeRamp } from '@/design/tokens';

export interface SettingsRowErrorProps {
  error: string | null;
  /** Names the words; the region around them is ``<testID>-region``. */
  testID: string;
  /**
   * Whether this draws the row's hairline, for a row that left its own off
   * (``ruled={false}``). Off when it sits inside the row, above that hairline.
   */
  ruled?: boolean;
}

/**
 * Why the last change to a Settings row did not go through: under the row's own
 * words, inside its hairline. The live region stays mounted while empty, so its
 * text is announced when it arrives.
 */
export const SettingsRowError = ({
  error,
  testID,
  ruled = false,
}: SettingsRowErrorProps): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  const shown = [styles.error, ruled ? styles.ruled : styles.inside];
  return (
    <View
      style={error === null ? null : shown}
      accessibilityLiveRegion="polite"
      testID={`${testID}-region`}
    >
      {error === null ? null : (
        <Text style={[t.caption, styles.errorText]} testID={testID}>
          {error}
        </Text>
      )}
    </View>
  );
};

const styles = StyleSheet.create({
  error: {
    paddingLeft: SETTINGS_ROW_TEXT_INSET,
  },
  ruled: {
    paddingBottom: rhythm.blockGap,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: surface.hairline,
  },
  inside: {
    marginTop: rhythm.blockGap / 3,
  },
  errorText: {
    color: colors.destructive.text,
  },
});
