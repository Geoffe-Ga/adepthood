import { X } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import type { IntervalBellConfig } from '../../engine/types';
import { DEFAULT_INTERVAL_BELL_INTERVAL } from '../defaults';

import { BellSoundPicker } from './BellSoundPicker';
import { Chip, DurationRow, LabeledRow, NumericField } from './shared';

import { decorativeHidden } from '@/components/a11yHidden';
import { BORDER_RADIUS, SPACING, accent, editorialType, ink, surface } from '@/design/tokens';

interface Props {
  value: IntervalBellConfig;
  onChange: (next: IntervalBellConfig) => void;
}

type SpacingKind = 'even' | 'custom';

const detectKind = (value: IntervalBellConfig): SpacingKind =>
  value.cue_offsets_minutes !== undefined && value.cue_offsets_minutes !== null ? 'custom' : 'even';

const IntervalBellForm = ({ value, onChange }: Props): React.JSX.Element => {
  const kind = detectKind(value);
  return (
    <View testID="interval-bell-form">
      <DurationRow
        value={value.duration_minutes}
        onChange={(duration_minutes) => onChange({ ...value, duration_minutes })}
        testID="interval-bell-duration"
      />
      <SpacingRow kind={kind} value={value} onChange={onChange} />
      {kind === 'even' ? (
        <EvenIntervalControls value={value} onChange={onChange} />
      ) : (
        <CustomOffsetControls value={value} onChange={onChange} />
      )}
      <BellSoundPicker
        label="Opening bell"
        value={value.start_bell_sound}
        place="start"
        onChange={(start_bell_sound) => onChange({ ...value, start_bell_sound })}
        testID="interval-bell-start-bell-sound"
      />
      <BellSoundPicker
        label="Interval bell"
        value={value.bell_tone}
        place="interval"
        onChange={(bell_tone) => onChange({ ...value, bell_tone })}
        testID="interval-bell-tone"
      />
      <BellSoundPicker
        label="Closing bell"
        value={value.end_bell_sound}
        place="end"
        onChange={(end_bell_sound) => onChange({ ...value, end_bell_sound })}
        testID="interval-bell-end-bell-sound"
      />
    </View>
  );
};

interface SpacingRowProps extends Props {
  kind: SpacingKind;
}

const SpacingRow = ({ kind, value, onChange }: SpacingRowProps): React.JSX.Element => {
  const switchKind = (next: SpacingKind) => {
    if (next === kind) return;
    if (next === 'even') {
      onChange({
        ...value,
        interval_minutes: DEFAULT_INTERVAL_BELL_INTERVAL,
        cue_offsets_minutes: null,
      });
    } else {
      onChange({ ...value, interval_minutes: null, cue_offsets_minutes: [] });
    }
  };
  return (
    <LabeledRow label="Spacing">
      <View style={localStyles.kindRow}>
        <Chip
          label="Even"
          active={kind === 'even'}
          onPress={() => switchKind('even')}
          testID="interval-bell-even"
        />
        <Chip
          label="Custom"
          active={kind === 'custom'}
          onPress={() => switchKind('custom')}
          testID="interval-bell-custom"
        />
      </View>
    </LabeledRow>
  );
};

const EvenIntervalControls = ({ value, onChange }: Props): React.JSX.Element => (
  <LabeledRow label="Interval (minutes)">
    <NumericField
      value={value.interval_minutes ?? null}
      onChange={(interval_minutes) => onChange({ ...value, interval_minutes })}
      placeholder={String(DEFAULT_INTERVAL_BELL_INTERVAL)}
      allowNull
      testID="interval-bell-interval"
    />
  </LabeledRow>
);

const CustomOffsetControls = ({ value, onChange }: Props): React.JSX.Element => {
  const offsets = value.cue_offsets_minutes ?? [];
  const removeAt = (index: number) => {
    const next = offsets.filter((_, i) => i !== index);
    onChange({ ...value, cue_offsets_minutes: next });
  };
  const append = (raw: number | null) => {
    if (raw === null || !Number.isFinite(raw)) return;
    onChange({ ...value, cue_offsets_minutes: [...offsets, raw] });
  };
  return (
    <View testID="interval-bell-offsets">
      <Text style={localStyles.subLabel}>Bell times (minutes from the start)</Text>
      <View style={localStyles.chipWrap}>
        {offsets.map((offset, index) => (
          <TouchableOpacity
            key={`${offset}-${index}`}
            accessibilityRole="button"
            accessibilityLabel={`Remove offset ${offset}`}
            onPress={() => removeAt(index)}
            style={localStyles.offsetChip}
            testID={`interval-bell-offset-${index}`}
          >
            <Text style={localStyles.offsetChipText}>{offset}</Text>
            <X {...decorativeHidden()} color={ink.primary} size={editorialType.action.fontSize} />
          </TouchableOpacity>
        ))}
      </View>
      <AddOffsetRow onAdd={append} />
    </View>
  );
};

const AddOffsetRow = ({ onAdd }: { onAdd: (raw: number | null) => void }): React.JSX.Element => {
  const [draft, setDraft] = React.useState<number | null>(null);
  return (
    <View style={localStyles.addRow}>
      <NumericField
        value={draft}
        onChange={setDraft}
        placeholder="e.g. 5"
        allowNull
        testID="interval-bell-offset-draft"
      />
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel="Add offset"
        onPress={() => {
          onAdd(draft);
          setDraft(null);
        }}
        style={localStyles.addButton}
        testID="interval-bell-offset-add"
      >
        <Text style={localStyles.addButtonText}>Add</Text>
      </TouchableOpacity>
    </View>
  );
};

const localStyles = StyleSheet.create({
  kindRow: { flexDirection: 'row', gap: SPACING.xs, flexWrap: 'wrap' },
  subLabel: { ...editorialType.caption, color: ink.soft, marginTop: SPACING.sm },
  chipWrap: { flexDirection: 'row', flexWrap: 'wrap', gap: SPACING.xs, marginVertical: SPACING.sm },
  offsetChip: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.xs,
    paddingVertical: SPACING.xs,
    paddingHorizontal: SPACING.sm,
    borderRadius: BORDER_RADIUS.lg,
    backgroundColor: surface.sunken,
  },
  offsetChipText: { ...editorialType.action, color: ink.primary },
  addRow: { flexDirection: 'row', alignItems: 'center', gap: SPACING.sm },
  addButton: {
    paddingVertical: SPACING.xs,
    paddingHorizontal: SPACING.md,
    borderRadius: BORDER_RADIUS.md,
    backgroundColor: accent.primary,
  },
  addButtonText: { color: accent.onPrimary, fontWeight: '600', fontSize: 13 },
});

export default IntervalBellForm;
