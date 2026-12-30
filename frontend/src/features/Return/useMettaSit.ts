/**
 * ``useMettaSit`` — one Return sit on the shared Practice ritual engine (no
 * second timer): the twenty-minute bell-to-bell timer, and the note of a sit
 * that ran its full length (#3951). Wherever the sit is played — today, the
 * Practice tab (#3973) — it is driven from here.
 *
 * Only a sit that ran to its end yields a window; closing early notes nothing
 * and costs nothing. The window is as long as the sitting itself: time spent
 * paused is no part of it (#3957). A finished sit is noted once through
 * ``onSitComplete``; a note that fails can be retried with the same instants.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { RETURN_SIT_CONFIG } from './returnWeekPractice';

import { createExpoAudioAdapter } from '@/features/Practice/engine/adapters/audio';
import { createExpoHapticsAdapter } from '@/features/Practice/engine/adapters/haptics';
import type { EngineDeps, RitualControls, RitualState } from '@/features/Practice/engine/types';
import { useKeepAwakeWhileRunning } from '@/features/Practice/engine/useKeepAwakeWhileRunning';
import { useRitualEngine } from '@/features/Practice/engine/useRitualEngine';

/** The two instants of one finished sit, as sent to the server. */
interface SitWindow {
  startedAt: string;
  endedAt: string;
}

export type SitNoteStatus = 'none' | 'noting' | 'noted' | 'failed';

export interface SitNote {
  status: SitNoteStatus;
  retry: () => void;
}

/** Note one finished sit; rejects when the note could not be made. */
export type OnSitComplete = (_startedAt: string, _endedAt: string) => Promise<void>;

export interface MettaSit {
  state: RitualState;
  controls: RitualControls;
  note: SitNote;
}

/** The engine's adapters: injected ones when given, else real bells and haptics. */
function useSitEngineDeps(injected: EngineDeps | undefined): EngineDeps {
  const [haptics] = useState(() => injected?.haptics ?? createExpoHapticsAdapter());
  const [audio] = useState(() => injected?.audio ?? createExpoAudioAdapter());
  useEffect(() => () => audio.dispose?.(), [audio]);
  return useMemo(() => ({ ...injected, haptics, audio }), [injected, haptics, audio]);
}

/**
 * The window of one finished sit: it ends when the engine completes and spans
 * the engine's own active time, so a long pause can neither stretch the sit nor
 * push it past the server's ceiling, where no retry could ever land (#3957).
 */
function useSitWindow(
  { status, elapsedMs }: Pick<RitualState, 'status' | 'elapsedMs'>,
  now: () => number,
): SitWindow | null {
  const [sit, setSit] = useState<SitWindow | null>(null);
  // Read through a ref so the ticking clock does not re-run the effect; by the
  // render that turns ``complete`` it holds the sit's final active time.
  const elapsedMsRef = useRef(elapsedMs);
  elapsedMsRef.current = elapsedMs;
  useEffect(() => {
    if (status !== 'complete') return;
    const endedAtMs = now();
    setSit({
      startedAt: new Date(endedAtMs - elapsedMsRef.current).toISOString(),
      endedAt: new Date(endedAtMs).toISOString(),
    });
  }, [status, now]);
  return sit;
}

/**
 * Note a finished sit once, and offer to retry the same window if it fails.
 * ``onSitComplete`` is read through a ref so a fresh callback from a parent
 * render can never re-note a sit already noted.
 */
function useSitNote(sit: SitWindow | null, onSitComplete: OnSitComplete): SitNote {
  const [status, setStatus] = useState<SitNoteStatus>('none');
  const onSitRef = useRef(onSitComplete);
  onSitRef.current = onSitComplete;
  const mountedRef = useRef(true);
  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );
  const note = useCallback((window: SitWindow): void => {
    setStatus('noting');
    onSitRef.current(window.startedAt, window.endedAt).then(
      () => mountedRef.current && setStatus('noted'),
      () => mountedRef.current && setStatus('failed'),
    );
  }, []);
  useEffect(() => {
    if (sit !== null) note(sit);
  }, [sit, note]);
  const retry = useCallback(() => {
    if (sit !== null) note(sit);
  }, [sit, note]);
  return { status, retry };
}

/** One sit: the timer, its controls, and the note of a finished one. */
export function useMettaSit(onSitComplete: OnSitComplete, engineDeps?: EngineDeps): MettaSit {
  const deps = useSitEngineDeps(engineDeps);
  const [state, controls] = useRitualEngine(RETURN_SIT_CONFIG, deps);
  useKeepAwakeWhileRunning(state.status);
  const now = deps.now ?? Date.now;
  const note = useSitNote(useSitWindow(state, now), onSitComplete);
  return { state, controls, note };
}
