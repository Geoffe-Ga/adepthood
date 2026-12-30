import { Check, ChevronDown, ChevronRight, Play, Square } from 'lucide-react-native';
import React, { useCallback, useState, useSyncExternalStore } from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import {
  previewingBell,
  subscribeBellPreview,
  toggleBellPreview,
} from '../../engine/adapters/bellPreview';
import {
  BELL_DESCRIPTIONS,
  BELL_LABELS,
  BELL_SOUNDS,
  DEFAULT_BELL_SOUND,
  resolveBellSound,
  type BellPlace,
  type BellSound,
} from '../../engine/bells';

import { decorativeHidden } from '@/components/a11yHidden';
import { BORDER_RADIUS, SPACING, accent, editorialType, ink, surface } from '@/design/tokens';

const ICON_SIZE = 18;

/** The bell previewing now, re-rendering when it changes. */
function usePreviewingBell(): BellSound | null {
  return useSyncExternalStore(subscribeBellPreview, previewingBell, previewingBell);
}

interface Props {
  /** Row heading, e.g. "Opening bell". */
  label: string;
  /** The stored value; unset or retired values show the bell they now mean. */
  value: BellSound | undefined;
  /** Which place's default an unset value rings. */
  place: BellPlace;
  onChange: (next: BellSound) => void;
  /** testID stem: ``<testID>-trigger``, ``<testID>-option-<bell>``, ``<testID>-preview-<bell>``. */
  testID: string;
}

/**
 * Choose which recorded bell one place in a practice rings, and listen first.
 *
 * Closed, the row shows the bell it rings now. Open, it lists all five bells,
 * each with its own preview button, so a bell can be heard before it is
 * chosen. Previews are shared across every picker on screen: starting one
 * stops any other.
 */
export const BellSoundPicker = ({
  label,
  value,
  place,
  onChange,
  testID,
}: Props): React.JSX.Element => {
  const [open, setOpen] = useState(false);
  const selected = resolveBellSound(value, place);
  const previewing = usePreviewingBell();
  const choose = useCallback(
    (bell: BellSound) => {
      onChange(bell);
      setOpen(false);
    },
    [onChange],
  );
  return (
    <View style={styles.container} testID={testID}>
      <PickerTrigger
        label={label}
        selected={selected}
        open={open}
        onToggle={() => setOpen((prev) => !prev)}
        testID={testID}
      />
      {open && (
        <View style={styles.options} testID={`${testID}-options`}>
          {BELL_SOUNDS.map((bell) => (
            <BellOption
              key={bell}
              bell={bell}
              isDefault={bell === DEFAULT_BELL_SOUND[place]}
              selected={bell === selected}
              previewing={bell === previewing}
              onChoose={choose}
              testID={testID}
            />
          ))}
        </View>
      )}
    </View>
  );
};

interface TriggerProps {
  label: string;
  selected: BellSound;
  open: boolean;
  onToggle: () => void;
  testID: string;
}

/** The closed row: the place's label and the bell it rings now. */
const PickerTrigger = ({
  label,
  selected,
  open,
  onToggle,
  testID,
}: TriggerProps): React.JSX.Element => {
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <TouchableOpacity
      accessibilityRole="button"
      accessibilityLabel={`${label}: ${BELL_LABELS[selected]}. Choose a bell`}
      accessibilityState={{ expanded: open }}
      onPress={onToggle}
      style={styles.trigger}
      testID={`${testID}-trigger`}
    >
      <Text style={styles.label}>{label}</Text>
      <View style={styles.triggerValue}>
        <Text style={styles.value} testID={`${testID}-value`}>
          {BELL_LABELS[selected]}
        </Text>
        <Chevron {...decorativeHidden()} color={ink.soft} size={ICON_SIZE} />
      </View>
    </TouchableOpacity>
  );
};

interface OptionProps {
  bell: BellSound;
  isDefault: boolean;
  selected: boolean;
  previewing: boolean;
  onChoose: (bell: BellSound) => void;
  testID: string;
}

const BellOption = ({
  bell,
  isDefault,
  selected,
  previewing,
  onChoose,
  testID,
}: OptionProps): React.JSX.Element => {
  const name = BELL_LABELS[bell];
  const PreviewIcon = previewing ? Square : Play;
  return (
    <View style={[styles.option, selected && styles.optionSelected]}>
      <TouchableOpacity
        accessibilityRole="button"
        accessibilityLabel={previewing ? `Stop ${name}` : `Listen to ${name}`}
        onPress={() => void toggleBellPreview(bell)}
        style={styles.preview}
        testID={`${testID}-preview-${bell}`}
      >
        <PreviewIcon {...decorativeHidden()} color={accent.primary} size={ICON_SIZE} />
      </TouchableOpacity>
      <TouchableOpacity
        accessibilityRole="radio"
        accessibilityLabel={isDefault ? `${name}, the default` : name}
        accessibilityState={{ selected }}
        onPress={() => onChoose(bell)}
        style={styles.choice}
        testID={`${testID}-option-${bell}`}
      >
        <View style={styles.choiceText}>
          <Text style={styles.optionName}>{isDefault ? `${name} (default)` : name}</Text>
          <Text style={styles.optionDescription}>{BELL_DESCRIPTIONS[bell]}</Text>
        </View>
        {selected && <Check {...decorativeHidden()} color={accent.primary} size={ICON_SIZE} />}
      </TouchableOpacity>
    </View>
  );
};

const styles = StyleSheet.create({
  container: { paddingVertical: SPACING.xs },
  trigger: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingVertical: SPACING.sm,
    gap: SPACING.md,
  },
  label: { ...editorialType.note, color: ink.primary, flexShrink: 1 },
  triggerValue: { flexDirection: 'row', alignItems: 'center', gap: SPACING.xs },
  value: { ...editorialType.action, color: accent.primary },
  options: {
    borderWidth: 1,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.md,
    backgroundColor: surface.raised,
    marginBottom: SPACING.sm,
  },
  option: {
    flexDirection: 'row',
    alignItems: 'center',
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: surface.hairline,
  },
  optionSelected: { backgroundColor: surface.sunken },
  preview: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  choice: {
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: SPACING.sm,
    paddingRight: SPACING.md,
    gap: SPACING.sm,
  },
  choiceText: { flex: 1 },
  optionName: { ...editorialType.action, color: ink.primary },
  optionDescription: { ...editorialType.note, color: ink.soft },
});
