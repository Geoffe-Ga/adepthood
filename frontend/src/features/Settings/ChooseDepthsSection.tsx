import React, { useEffect } from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import ReturnModeRow from './ReturnModeRow';
import { sanghaInviteUrl } from './sanghaInvite';
import { SettingsSwitch } from './shared/SettingsSwitch';

import { EditorialSection } from '@/components/layout/EditorialSection';
import { SANGHA_INVITE_URL } from '@/config';
import { useAuth } from '@/context/AuthContext';
import { ink, rhythm, surface, touchTarget, type as typeRamp } from '@/design/tokens';
import { DEPTHS_SECTION_TITLE, type ScreenFlag } from '@/features/Depth/screens';
import { ScreenToggleGroups } from '@/features/Depth/ScreenToggleGroups';
import { useScreenFlags } from '@/navigation/useScreenFlags';
import {
  load,
  selectEnableSangha,
  update,
  useDepthPreferencesStore,
} from '@/store/useDepthPreferencesStore';

/**
 * "Choose your depths" — the Settings surface for the you-choose-your-depth
 * toggles. Since #4017 it offers the same six screen switches as the
 * first-login chooser, grouped the same way (Journaling, Praxis, APTITUDE)
 * through the one shared ``ScreenToggleGroups``, then the Sangha. Turning any
 * of them off is a valid choice, not a loss, so the copy stays invitational and
 * free of streak-shame or pressure. The last screen still on cannot be turned
 * off, and says why.
 *
 * The Sangha's only destination is the door ``SanghaSection`` renders directly
 * below this section, and that door exists only in a build with an ``https``
 * invite configured — so the Sangha switch and the Digital Sangha section are
 * always offered together, and an unconfigured app says nothing about the
 * Sangha here either. A switch with nothing behind it would persist a choice
 * that changes nothing visible.
 *
 * State is read straight from the depth-preferences store (no local mirror) and
 * loaded once on mount; each toggle dispatches a single-key partial update.
 *
 * The section closes on the Return's own switch (``ReturnModeRow``, #3950),
 * which owns its state through ``useReturnMode`` and is absent while habits
 * are declined.
 */

/** The journal floor, stated: it is the floor, and still a choice (em dash U+2014). */
const FLOOR_STATEMENT =
  'Your journal is the floor beneath everything — and, like every screen here, yours to keep or set aside. Nothing below is required.';

/**
 * Framing caption: turning a depth off is a choice, not a loss. Optional is
 * not ungated, so it also says the Course's readings follow a schedule.
 */
const FRAMING_CAPTION =
  'Turn any depth on or off whenever it fits your life. Turning one off is a choice, not a loss. ' +
  'Some readings follow a schedule.';

/** The Sangha: a depth but not a screen, so it sits after the six. */
const SANGHA = {
  key: 'sangha',
  label: 'Sangha',
  gain: 'Find company that helps you feel less alone in the room you are actually in.',
} as const;

/**
 * Whether this build has a door for the Sangha switch to open or close. Read
 * at render rather than import, over the same resolver ``SanghaSection`` uses,
 * so a replaced invite needs no store release.
 */
const sanghaOffered = (): boolean => sanghaInviteUrl(SANGHA_INVITE_URL) !== null;

interface DepthToggleRowProps {
  label: string;
  gain: string;
  gainTestID: string;
  value: boolean;
  testID: string;
  rowTestID: string;
  onValueChange: (_value: boolean) => void;
}

/** A single ring row: a labelled switch on a >=44dp touch target. */
const DepthToggleRow = ({
  label,
  gain,
  gainTestID,
  value,
  testID,
  rowTestID,
  onValueChange,
}: DepthToggleRowProps): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  return (
    <View style={styles.row} testID={rowTestID}>
      <View style={styles.rowCopy}>
        <Text style={[t.body, styles.rowLabel]}>{label}</Text>
        <Text style={[t.caption, styles.rowGain]} testID={gainTestID}>
          {gain}
        </Text>
      </View>
      <SettingsSwitch
        testID={testID}
        accessibilityLabel={label}
        accessibilityHint={gain}
        accessibilityState={{ checked: value }}
        value={value}
        onValueChange={onValueChange}
      />
    </View>
  );
};

const ChooseDepthsSection = (): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const { token } = useAuth();
  const screens = useScreenFlags();
  const sangha = useDepthPreferencesStore(selectEnableSangha);

  useEffect(() => {
    if (token) void load(token);
  }, [token]);

  const onScreenChange = (flag: ScreenFlag, value: boolean): void => {
    void update({ [flag]: value }, token ?? undefined);
  };

  return (
    <EditorialSection title={DEPTHS_SECTION_TITLE} testID="settings-group-depths">
      <Text
        style={[t.body, styles.floorLine]}
        accessibilityRole="text"
        testID="depths-floor-statement"
      >
        {FLOOR_STATEMENT}
      </Text>
      <Text style={[t.caption, styles.caption]}>{FRAMING_CAPTION}</Text>
      <ScreenToggleGroups values={screens} onChange={onScreenChange} testIDPrefix="depth" />
      {sanghaOffered() ? (
        <DepthToggleRow
          label={SANGHA.label}
          gain={SANGHA.gain}
          gainTestID={`depth-gain-${SANGHA.key}`}
          value={sangha}
          testID={`depth-toggle-${SANGHA.key}`}
          rowTestID={`depth-row-${SANGHA.key}`}
          onValueChange={(value) => void update({ enable_sangha: value }, token ?? undefined)}
        />
      ) : null}
      {/* The Return is a way back into habits, so it sits with them (#3950). */}
      <ReturnModeRow />
    </EditorialSection>
  );
};

const styles = StyleSheet.create({
  floorLine: {
    color: ink.primary,
  },
  caption: {
    color: ink.soft,
    marginTop: rhythm.blockGap / 3,
    marginBottom: rhythm.blockGap,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    minHeight: touchTarget.minimum,
    paddingVertical: rhythm.blockGap,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: surface.hairline,
  },
  rowLabel: {
    color: ink.primary,
  },
  rowCopy: {
    flex: 1,
    minWidth: 0,
    paddingRight: rhythm.blockGap,
  },
  rowGain: {
    color: ink.soft,
    marginTop: rhythm.blockGap / 3,
  },
});

export default ChooseDepthsSection;
