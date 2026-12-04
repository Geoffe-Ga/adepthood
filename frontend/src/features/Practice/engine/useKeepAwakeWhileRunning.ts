/**
 * Hold the screen awake only while a ritual engine is ``running``.
 *
 * Shared by every timed session (the Practice ritual and the Return's daily
 * sit, #3951) so they agree on one wake-lock rule rather than each carrying
 * its own copy.
 */
import { activateKeepAwakeAsync, deactivateKeepAwake } from 'expo-keep-awake';
import { useEffect } from 'react';

import type { EngineStatus } from './types';

/** The wake-lock tag every timed session shares; only one runs at a time. */
export const KEEP_AWAKE_TAG = 'ritual-engine';

export function useKeepAwakeWhileRunning(status: EngineStatus): void {
  // Pair `activateKeepAwakeAsync` with `deactivateKeepAwake` so the device
  // is only kept awake while the engine is actively running. A bare
  // unconditional `useKeepAwake()` would hold the wake-lock for the entire
  // active session — including the idle window before tap-Start and the
  // post-complete insight modal — which would drain the battery for users
  // who walk away from the screen after setting up a practice.
  useEffect(() => {
    if (status !== 'running') return undefined;
    void activateKeepAwakeAsync(KEEP_AWAKE_TAG);
    return () => {
      // `deactivateKeepAwake` returns a Promise on native but a useEffect
      // cleanup must return `void`; fire-and-forget is correct here — the
      // OS settles the wake-lock at its own pace.
      void deactivateKeepAwake(KEEP_AWAKE_TAG);
    };
  }, [status]);
}
