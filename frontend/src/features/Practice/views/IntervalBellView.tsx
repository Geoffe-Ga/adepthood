import { ArrowRight, Check, type LucideIcon } from 'lucide-react-native';
import React, { useMemo } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';

import { scheduledCues } from '../engine/cues';
import type { CueKind, IntervalBellConfig, RitualControls, RitualState } from '../engine/types';

import { formatTime, spokenTime } from './formatTime';
import RitualControlsBar from './RitualControlsBar';
import type { SessionSurface } from './sessionSurface';
import { useSessionSurface } from './sessionSurface';
import {
  SESSION_BIG_TIME,
  SESSION_CAPTION_LABEL,
  SESSION_LIST_MAX_HEIGHT,
  SessionContainer,
} from './shared';

import { Glyph } from '@/components/Glyph';
import { SPACING } from '@/design/tokens';

interface Props {
  config: IntervalBellConfig;
  state: RitualState;
  controls: RitualControls;
}

const IntervalBellView = ({ config, state, controls }: Props): React.JSX.Element => {
  const surface = useSessionSurface();
  // Cue schedule is config-derived and pure; memoise so engine TICK re-renders
  // (which arrive 10× per second) don't rebuild the list each time.
  const cues = useMemo(() => scheduledCues(config), [config]);
  const untilNextMs =
    state.nextCueAtMs !== null ? Math.max(0, state.nextCueAtMs - state.elapsedMs) : 0;
  return (
    <SessionContainer testID="interval-bell-view" style={styles.container}>
      <Text style={[styles.label, { color: surface.textSoft }]}>next bell</Text>
      <Text
        style={[styles.time, { color: surface.text }]}
        testID="interval-bell-next"
        accessibilityRole="timer"
        accessibilityLabel={spokenTime(untilNextMs, 'next')}
        accessibilityLiveRegion="polite"
      >
        {formatTime(untilNextMs)}
      </Text>
      <ScrollView
        style={styles.list}
        contentContainerStyle={styles.listContent}
        testID="interval-bell-offsets"
      >
        {cues.map((cue, idx) => (
          // Read-only derived schedule (no reorder/delete of editable rows), so
          // it rebuilds wholesale on config change — but key by the cue's
          // intrinsic identity (kind + offset) rather than the array index.
          <OffsetRow
            key={`${cue.kind}-${cue.atMs}`}
            atMs={cue.atMs}
            kind={cue.kind}
            struck={idx < state.cuesStruck}
            upcoming={idx === state.cuesStruck}
            surface={surface}
          />
        ))}
      </ScrollView>
      <RitualControlsBar status={state.status} controls={controls} />
    </SessionContainer>
  );
};

/** User-facing names; engine cue discriminators remain unchanged. */
const CUE_LABELS: Record<CueKind, string> = {
  start_bell: 'Opening bell',
  interval_bell: 'Interval bell',
  end_bell: 'Closing bell',
  halfway_bell: 'Halfway bell',
  metronome_tick: 'Metronome beat',
};

interface OffsetRowProps {
  atMs: number;
  kind: CueKind;
  struck: boolean;
  upcoming: boolean;
  surface: SessionSurface;
}

const OffsetRow = ({
  atMs,
  kind,
  struck,
  upcoming,
  surface,
}: OffsetRowProps): React.JSX.Element => (
  <View
    style={[styles.row, upcoming && { backgroundColor: surface.raised }]}
    testID={`interval-bell-row-${atMs}`}
  >
    <Text
      style={[
        styles.rowTime,
        { color: surface.text },
        struck && [styles.rowStruck, { color: surface.textMuted }],
      ]}
    >
      {formatTime(atMs)}
    </Text>
    <Text
      style={[
        styles.rowKind,
        { color: surface.textSoft },
        struck && [styles.rowStruck, { color: surface.textMuted }],
      ]}
    >
      {CUE_LABELS[kind]}
    </Text>
    <RowMark
      state={struck ? 'struck' : upcoming ? 'upcoming' : 'waiting'}
      color={surface.accent}
      testID={`interval-bell-row-mark-${atMs}`}
    />
  </View>
);

/** Width held for a row's trailing mark, so times and kinds line up down the list. */
const ROW_MARK_WIDTH = 24;

/** Where a bell stands in the sitting: rung, next to ring, or further off. */
type RowMarkState = 'struck' | 'upcoming' | 'waiting';

/** The icon each marked state draws; a bell further off draws none. */
const ROW_MARK_ICONS: Readonly<Record<Exclude<RowMarkState, 'waiting'>, LucideIcon>> = {
  struck: Check,
  upcoming: ArrowRight,
};

/** The trailing mark of a bell row. Its column is held even when it draws nothing. */
const RowMark = ({
  state,
  color,
  testID,
}: {
  state: RowMarkState;
  color: string;
  testID: string;
}): React.JSX.Element =>
  state === 'waiting' ? (
    <View style={styles.rowMarkEmpty} testID={testID} />
  ) : (
    <Glyph icon={ROW_MARK_ICONS[state]} textStyle={[styles.rowMark, { color }]} testID={testID} />
  );

const styles = StyleSheet.create({
  container: { flex: 1 },
  label: {
    ...SESSION_CAPTION_LABEL,
    marginTop: SPACING.xl,
  },
  time: {
    ...SESSION_BIG_TIME,
    marginVertical: SPACING.md,
  },
  list: { width: '100%', maxHeight: SESSION_LIST_MAX_HEIGHT, marginVertical: SPACING.md },
  listContent: { paddingVertical: SPACING.sm },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: SPACING.sm,
    paddingHorizontal: SPACING.md,
    borderRadius: 8,
  },
  rowTime: {
    flexShrink: 0,
    minWidth: 64,
    paddingRight: SPACING.sm,
    fontSize: 16,
    fontVariant: ['tabular-nums'],
  },
  rowKind: { flex: 1, minWidth: 0, fontSize: 14 },
  rowMark: { minWidth: ROW_MARK_WIDTH, flexShrink: 0, textAlign: 'right', fontSize: 16 },
  rowMarkEmpty: { minWidth: ROW_MARK_WIDTH, flexShrink: 0 },
  rowStruck: { textDecorationLine: 'line-through' },
});

export default IntervalBellView;
