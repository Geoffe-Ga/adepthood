import React, { useEffect } from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import ReturnModeRow from './ReturnModeRow';
import { sanghaInviteUrl } from './sanghaInvite';
import { SettingsSwitch } from './shared/SettingsSwitch';

import type { DepthPreferencesUpdate } from '@/api';
import { EditorialSection } from '@/components/layout/EditorialSection';
import { SANGHA_INVITE_URL } from '@/config';
import { useAuth } from '@/context/AuthContext';
import { ink, rhythm, surface, touchTarget, type as typeRamp } from '@/design/tokens';
import {
  load,
  selectEnableCourse,
  selectEnableHabits,
  selectEnablePractices,
  selectEnableSangha,
  update,
  useDepthPreferencesStore,
} from '@/store/useDepthPreferencesStore';

/**
 * "Choose your depths" — the Settings surface for the you-choose-your-depth ring
 * toggles. The journal floor is always on and is stated as text, never a switch:
 * turning any of the optional depths off is a valid choice, not a loss, so the
 * copy stays invitational and free of streak-shame or pressure.
 *
 * A switch is offered only where the build has a destination for it to open or
 * close. Habits, Practice and Course always do. The Sangha's only destination
 * is the door ``SanghaSection`` renders directly below this section, and that
 * door exists only in a build with an ``https`` invite configured — so the
 * Sangha switch and the Digital Sangha section are always offered together, and
 * an unconfigured app says nothing about the Sangha here either. A switch with
 * nothing behind it would persist a choice that changes nothing visible.
 *
 * State is read straight from the depth-preferences store (no local mirror) and
 * loaded once on mount; each toggle dispatches a single-key partial update.
 *
 * The section closes on the Return's own switch (``ReturnModeRow``, #3950),
 * which owns its state through ``useReturnMode`` and is absent while habits
 * are declined.
 */

const SECTION_TITLE = 'Choose your depths';

/** The always-on journal floor — stated, never toggled (em dash U+2014). */
const FLOOR_STATEMENT =
  'Your journal is always here — the floor beneath everything. Nothing below is required.';

/**
 * Framing caption: turning a depth off is a choice, not a loss. Optional is
 * not ungated, so it also says the Course's readings follow a schedule.
 */
const FRAMING_CAPTION =
  'Turn any depth on or off whenever it fits your life. Turning one off is a choice, not a loss. ' +
  'Some readings follow a schedule.';

/** One optional depth: its label, store key, and stable testID slug. */
interface DepthDefinition {
  key: 'habits' | 'practices' | 'course' | 'sangha';
  label: string;
  gain: string;
  enableKey: keyof DepthPreferencesUpdate;
  /**
   * Whether this build has a destination for the depth. Absent means the
   * destination always ships (Habits, Practice and Course each own a drawer
   * and tab route). Present, it is consulted at render — the same shape as
   * ``ring?`` on ``NavDestination``. A switch with nothing behind it would
   * persist a choice that changes nothing visible.
   */
  offered?: () => boolean;
}

const DEPTHS: readonly DepthDefinition[] = [
  {
    key: 'habits',
    label: 'Habits',
    gain: 'Build one habit from one minute a day across three weeks.',
    enableKey: 'enable_habits',
  },
  {
    key: 'practices',
    label: 'Practices',
    gain: 'Grow a practice from one minute to 45 minutes across the arc.',
    enableKey: 'enable_practices',
  },
  {
    key: 'course',
    label: 'Course',
    gain: 'Explore ten capacities through readings paced by the calendar.',
    enableKey: 'enable_course',
  },
  {
    key: 'sangha',
    label: 'Sangha',
    gain: 'Find company that helps you feel less alone in the room you are actually in.',
    enableKey: 'enable_sangha',
    // The Sangha's only destination is the door ``SanghaSection`` opens. Both
    // gates read the same resolver over the same config constant, at render
    // rather than import, so a replaced invite needs no store release.
    offered: () => sanghaInviteUrl(SANGHA_INVITE_URL) !== null,
  },
] as const;

/** A depth is offered unless its registry entry says this build has no destination for it. */
const isOffered = (depth: DepthDefinition): boolean =>
  depth.offered === undefined || depth.offered();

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

  const enabled = {
    habits: useDepthPreferencesStore(selectEnableHabits),
    practices: useDepthPreferencesStore(selectEnablePractices),
    course: useDepthPreferencesStore(selectEnableCourse),
    sangha: useDepthPreferencesStore(selectEnableSangha),
  };

  useEffect(() => {
    if (token) void load(token);
  }, [token]);

  // Filtered in the component body so the Sangha gate reads config at render.
  const offeredDepths = DEPTHS.filter(isOffered);

  return (
    <EditorialSection title={SECTION_TITLE} testID="settings-group-depths">
      <Text
        style={[t.body, styles.floorLine]}
        accessibilityRole="text"
        testID="depths-floor-statement"
      >
        {FLOOR_STATEMENT}
      </Text>
      <Text style={[t.caption, styles.caption]}>{FRAMING_CAPTION}</Text>
      {offeredDepths.map((depth) => (
        <DepthToggleRow
          key={depth.key}
          label={depth.label}
          gain={depth.gain}
          gainTestID={`depth-gain-${depth.key}`}
          value={enabled[depth.key]}
          testID={`depth-toggle-${depth.key}`}
          rowTestID={`depth-row-${depth.key}`}
          onValueChange={(value) => void update({ [depth.enableKey]: value }, token ?? undefined)}
        />
      ))}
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
