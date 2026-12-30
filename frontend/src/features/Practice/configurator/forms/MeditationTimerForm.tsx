import React from 'react';
import { View } from 'react-native';

import type { BellPlace } from '../../engine/bells';
import type { MeditationTimerConfig } from '../../engine/types';

import { BellSoundPicker } from './BellSoundPicker';
import { DurationRow, ToggleRow } from './shared';

interface Props {
  value: MeditationTimerConfig;
  onChange: (next: MeditationTimerConfig) => void;
  /** Optional override so the field's testIDs are unique when embedded. */
  idPrefix?: string;
}

type Toggle = 'start_bell' | 'halfway_bell' | 'end_bell';
type Sound = 'start_bell_sound' | 'halfway_bell_sound' | 'end_bell_sound';

interface Boundary {
  place: BellPlace;
  label: string;
  toggle: Toggle;
  sound: Sound;
  /** Whether the bell rings when the config leaves its toggle unset. */
  onByDefault: boolean;
  /** testID stem, e.g. ``start-bell`` → ``<prefix>-start-bell`` / ``<prefix>-start-bell-sound``. */
  stem: string;
}

/** The three boundary bells, each a toggle and, while on, a choice of bell. */
const BOUNDARIES: readonly Boundary[] = [
  {
    place: 'start',
    label: 'Start bell',
    toggle: 'start_bell',
    sound: 'start_bell_sound',
    onByDefault: true,
    stem: 'start-bell',
  },
  {
    place: 'halfway',
    label: 'Halfway bell',
    toggle: 'halfway_bell',
    sound: 'halfway_bell_sound',
    onByDefault: false,
    stem: 'halfway-bell',
  },
  {
    place: 'end',
    label: 'End bell',
    toggle: 'end_bell',
    sound: 'end_bell_sound',
    onByDefault: true,
    stem: 'end-bell',
  },
];

const MeditationTimerForm = ({
  value,
  onChange,
  idPrefix = 'meditation-timer',
}: Props): React.JSX.Element => {
  const update = (patch: Partial<MeditationTimerConfig>) => onChange({ ...value, ...patch });
  return (
    <View testID={`${idPrefix}-form`}>
      <DurationRow
        value={value.duration_minutes}
        onChange={(duration_minutes) => update({ duration_minutes })}
        testID={`${idPrefix}-duration`}
      />
      {BOUNDARIES.map((boundary) => (
        <BoundaryBell
          key={boundary.place}
          boundary={boundary}
          value={value}
          update={update}
          idPrefix={idPrefix}
        />
      ))}
    </View>
  );
};

interface BoundaryBellProps {
  boundary: Boundary;
  value: MeditationTimerConfig;
  update: (patch: Partial<MeditationTimerConfig>) => void;
  idPrefix: string;
}

const BoundaryBell = ({
  boundary,
  value,
  update,
  idPrefix,
}: BoundaryBellProps): React.JSX.Element => {
  const on = value[boundary.toggle] ?? boundary.onByDefault;
  return (
    <>
      <ToggleRow
        label={boundary.label}
        value={on}
        onChange={(next) => update({ [boundary.toggle]: next })}
        testID={`${idPrefix}-${boundary.stem}`}
      />
      {on && (
        <BellSoundPicker
          label={`${boundary.label} sound`}
          value={value[boundary.sound]}
          place={boundary.place}
          onChange={(next) => update({ [boundary.sound]: next })}
          testID={`${idPrefix}-${boundary.stem}-sound`}
        />
      )}
    </>
  );
};

export default MeditationTimerForm;
