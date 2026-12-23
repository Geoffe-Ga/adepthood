// Bring a stored config's bell fields up to the current bell library.
//
// A config saved before the recorded bells (2026-12) may name a synthesized
// tone that no longer exists ("bowl", "chime"). The backend already rewrites
// those on every read (`LEGACY_BELL_SOUNDS` in
// `backend/src/schemas/practice_mode_config.py`), so this is the client's half:
// a config cached on the device, or handed over by an older build, opens in the
// configurator with its bells resolved rather than failing validation on a bell
// the user can no longer see or pick.

import { isBellSound, resolveBellSound, type BellPlace } from './bells';
import type { MeditationTimerConfig, ModeConfig } from './types';

type BellField = 'bell_tone' | 'start_bell_sound' | 'halfway_bell_sound' | 'end_bell_sound';

const FIELD_PLACES: Readonly<Record<BellField, BellPlace>> = {
  bell_tone: 'interval',
  start_bell_sound: 'start',
  halfway_bell_sound: 'halfway',
  end_bell_sound: 'end',
};

/**
 * Return `config` with every bell field that names a bell the library lacks
 * replaced by the bell it now means. Fields that are unset or already current
 * are left exactly as they are, and an untouched config is returned as the
 * same object, so a dirty check against the original still reads clean.
 */
export function withCurrentBells<C extends ModeConfig>(config: C): C {
  if (config.mode === 'metronome') {
    const timer: MeditationTimerConfig = replaceStaleBells(config.timer);
    return timer === config.timer ? config : { ...config, timer };
  }
  return replaceStaleBells(config);
}

function replaceStaleBells<T extends object>(config: T): T {
  const record = config as Record<string, unknown>;
  const patch: Record<string, unknown> = {};
  for (const field of Object.keys(FIELD_PLACES) as BellField[]) {
    const value = record[field];
    if (value === undefined || isBellSound(value)) continue;
    patch[field] = resolveBellSound(value, FIELD_PLACES[field]);
  }
  return Object.keys(patch).length === 0 ? config : { ...config, ...patch };
}
