// Preview playback for the bell picker: one bell at a time, outside any session.
//
// Every picker row on screen shares this one previewer, so starting a preview
// stops whichever was playing — two bells previewing over each other would make
// neither choice audible. Players are built on first preview, not on open, so
// opening the configurator costs nothing until someone listens.

import { BELL_LENGTH_SECONDS, type BellSound } from '../bells';

import { configureAudioSessionOnce, createBellPlayer, type PlayableSound } from './audio';

import { reportDiagnostic } from '@/observability/diagnostics';

const MS_PER_SECOND = 1000;

type Listener = () => void;

interface PreviewState {
  players: Map<BellSound, PlayableSound>;
  playing: BellSound | null;
  endTimer: ReturnType<typeof setTimeout> | null;
  listeners: Set<Listener>;
}

const state: PreviewState = {
  players: new Map(),
  playing: null,
  endTimer: null,
  listeners: new Set(),
};

function notify(): void {
  for (const listener of state.listeners) listener();
}

function setPlaying(bell: BellSound | null): void {
  if (state.endTimer !== null) clearTimeout(state.endTimer);
  state.endTimer =
    bell === null
      ? null
      : setTimeout(() => setPlaying(null), BELL_LENGTH_SECONDS[bell] * MS_PER_SECOND);
  state.playing = bell;
  notify();
}

function playerFor(bell: BellSound): PlayableSound | null {
  const existing = state.players.get(bell);
  if (existing) return existing;
  try {
    const player = createBellPlayer(bell);
    state.players.set(bell, player);
    return player;
  } catch {
    reportDiagnostic('audio_cue_unavailable');
    return null;
  }
}

/** The bell previewing now, or null. */
export function previewingBell(): BellSound | null {
  return state.playing;
}

/** Stop any preview that is playing. */
export function stopBellPreview(): void {
  if (state.playing === null) return;
  state.players.get(state.playing)?.pause?.();
  setPlaying(null);
}

/** Play `bell` from its strike, stopping any other preview first. */
export async function playBellPreview(bell: BellSound): Promise<void> {
  stopBellPreview();
  configureAudioSessionOnce();
  const player = playerFor(bell);
  if (!player) return;
  try {
    await player.seekTo(0);
    player.play();
    setPlaying(bell);
  } catch {
    reportDiagnostic('audio_cue_unavailable');
    setPlaying(null);
  }
}

/** Tap behaviour of a preview button: play this bell, or stop it if it is the one playing. */
export function toggleBellPreview(bell: BellSound): Promise<void> {
  if (state.playing === bell) {
    stopBellPreview();
    return Promise.resolve();
  }
  return playBellPreview(bell);
}

/**
 * Listen for preview changes. When the last listener leaves (the picker
 * closed), the preview stops and its players are released.
 */
export function subscribeBellPreview(listener: Listener): () => void {
  state.listeners.add(listener);
  return () => {
    state.listeners.delete(listener);
    if (state.listeners.size > 0) return;
    stopBellPreview();
    for (const player of state.players.values()) player.remove();
    state.players.clear();
  };
}
