// Audio adapter implementations for the ritual engine. Each bell cue rings one
// of the five recorded bells in `../bells.ts`, bundled as MP3s under
// `frontend/assets/sounds/bells/` (sources and licences in CREDITS.md there).
// If a bell's player cannot be built or a play fails, the adapter logs a single
// warning for that bell and goes quiet for it — a bell that cannot sound must
// not break the practice session.
//
// History: #1419 shipped six 0-byte `bell-*.mp3` placeholders that played
// silence without failing, so they were replaced by bells synthesized in code.
// On 2026-12-23 the owner asked for real recordings, chosen per place. The
// silence #1419 hid is now caught where it would start: `bellAssets.test.ts`
// fails on a bundled file that is empty, not an MP3, quiet, or the wrong length.
//
// The recordings ring for 8 to 30 seconds, which the synthesized bells (all
// under 2.5 s) never did. Two consequences are handled here on purpose:
//   - Strikes closer together than a ring is long OVERLAP, as a real bell's
//     would: each bell keeps a few players, and a new strike takes an idle one
//     rather than cutting off the ring before it. Only past
//     `MAX_VOICES_PER_BELL` rings at once is the oldest restarted.
//   - A session that closes mid-ring lets the ring finish: `dispose` releases a
//     still-playing player only once its recording would have ended.

import { createAudioPlayer, setAudioModeAsync } from 'expo-audio';
import { Platform } from 'react-native';

import { BELL_LENGTH_SECONDS, BELL_SOUNDS, resolveBellSound, type BellPlace } from '../bells';
import type { AudioAdapter, BellSound, CueKind } from '../types';

import { BELL_ASSETS } from './bellAssets';

import { reportDiagnostic } from '@/observability/diagnostics';

/**
 * Most simultaneous rings of ONE bell. Interval strikes can be 5 s apart while
 * the gong rings for 27 s; three overlapping rings carry the tail of the strike
 * before last, which by then has fallen far below the new strike.
 */
export const MAX_VOICES_PER_BELL = 3;

const MS_PER_SECOND = 1000;
/** Slack past a recording's end before a deferred release, so the tail is never clipped. */
const RELEASE_GRACE_MS = 250;

/** The place whose default a cue rings when it names no bell. */
const CUE_PLACES: Readonly<Record<Exclude<CueKind, 'metronome_tick'>, BellPlace>> = {
  start_bell: 'start',
  halfway_bell: 'halfway',
  interval_bell: 'interval',
  end_bell: 'end',
};

let audioSessionConfigured = false;

/**
 * Ask iOS to keep playing when the ringer switch is silent.
 *
 * expo-audio defaults `playsInSilentMode` to false, so without this the bells
 * are inaudible in a meditation app's single most likely device state.
 * `mixWithOthers` is deliberate: a bell should ring over whatever ambient
 * audio the user chose rather than duck it. A no-op on web and Android.
 *
 * The `.catch` is load-bearing: a bare `void` on a rejecting promise is an
 * unhandled rejection, over an optional convenience. Exported for the picker's
 * preview, which plays bells outside any session.
 */
export function configureAudioSessionOnce(): void {
  if (audioSessionConfigured) return;
  audioSessionConfigured = true;
  void setAudioModeAsync({ playsInSilentMode: true, interruptionMode: 'mixWithOthers' }).catch(
    () => {
      reportDiagnostic('audio_session_failed');
    },
  );
}

// Structural type for the subset of expo-audio's AudioPlayer this adapter uses.
// The adapter depends on the operations it performs, not the class typing.
//
// expo-audio separates seeking from playing, so restarting a player is
// `seekTo(0)` then `play()`. That ordering matters: a reused player must start
// from the strike, not resume wherever it was.
export interface PlayableSound {
  seekTo: (seconds: number) => Promise<void>;
  play: () => void;
  pause?: () => void;
  remove: () => void;
  /** True while the recording is sounding. */
  readonly playing?: boolean;
  /** expo-audio's paused state; on web it mirrors the media element synchronously. */
  readonly paused?: boolean;
  /** Seconds into the recording; 0 until the platform reports it. */
  readonly currentTime?: number;
  /** Length of the recording in seconds; 0 or NaN until loaded. */
  readonly duration?: number;
}

/** Build a player for one bundled bell. Throws if the platform cannot. */
export function createBellPlayer(bell: BellSound): PlayableSound {
  return createAudioPlayer(BELL_ASSETS[bell]) as unknown as PlayableSound;
}

/**
 * Whether the browser refused the play just requested.
 *
 * expo-audio's web player drops the promise the media element's `play()`
 * returns, so a blocked autoplay (NotAllowedError) never reaches a catch. It is
 * still observable without a timer: the HTML `play()` algorithm refuses
 * *before* it clears `paused`, so an element still paused straight after
 * `play()` was refused. Native players settle `paused` asynchronously, so the
 * check is web-only.
 */
export function playbackRefused(sound: PlayableSound): boolean {
  return Platform.OS === 'web' && sound.paused === true;
}

/** Milliseconds until `sound`'s recording of `bell` would finish on its own. */
export function remainingRingMs(sound: PlayableSound, bell: BellSound): number {
  const reported = sound.duration;
  const length =
    reported !== undefined && Number.isFinite(reported) && reported > 0
      ? reported
      : BELL_LENGTH_SECONDS[bell];
  const at = sound.currentTime ?? 0;
  const left = Math.min(Math.max(length - at, 0), length);
  return left * MS_PER_SECOND + RELEASE_GRACE_MS;
}

/** Remove `sound` now if silent, else once its ring would have ended. */
export function releaseWhenQuiet(sound: PlayableSound, bell: BellSound): void {
  if (sound.playing !== true) {
    sound.remove();
    return;
  }
  setTimeout(() => sound.remove(), remainingRingMs(sound, bell));
}

/** No-op adapter for tests and surfaces that ring nothing. */
export function createNoopAudioAdapter(): AudioAdapter {
  return {
    play: () => undefined,
    dispose: () => undefined,
  };
}

/** Reports, at most once per adapter, that a bell genuinely failed to play. */
type UnavailableReporter = () => void;

/**
 * Wrap the caller's optional callback so it fires at most once, and never
 * synchronously: a player can fail during the caller's own render (adapters
 * are built in a `useState` initializer), where a state update is illegal.
 */
function onceDeferred(onUnavailable?: () => void): UnavailableReporter {
  let reported = false;
  return () => {
    if (reported || onUnavailable === undefined) return;
    reported = true;
    void Promise.resolve().then(onUnavailable);
  };
}

interface Voice {
  sound: PlayableSound;
  /** Order in which this voice last started, for picking the oldest ring. */
  startedSeq: number;
}

interface BellPool {
  voices: Voice[];
  failed: boolean;
}

interface AdapterState {
  pools: Map<BellSound, BellPool>;
  report: UnavailableReporter;
  seq: number;
  disposed: boolean;
}

/**
 * expo-audio-backed adapter for one session (or one Return sit).
 *
 * Every bell gets one player up front, so the first strike of any bell plays
 * without a load delay; further players are made only when rings overlap.
 * `onUnavailable` is told (once) when a bell *fails* — its player cannot be
 * built, a play throws, or the browser refuses the play (see
 * {@link playbackRefused}) — so the session can say so. The metronome tick is
 * silent by design and is never a failure.
 */
export function createExpoAudioAdapter(onUnavailable?: () => void): AudioAdapter {
  configureAudioSessionOnce();
  const state: AdapterState = {
    pools: new Map(),
    report: onceDeferred(onUnavailable),
    seq: 0,
    disposed: false,
  };
  for (const bell of BELL_SOUNDS) {
    const pool: BellPool = { voices: [], failed: false };
    state.pools.set(bell, pool);
    addVoice(bell, pool, state);
  }
  return {
    play: (kind, bell) => playCue(kind, bell, state),
    dispose: () => disposeAll(state),
  };
}

/** Build one more player for `bell`; on failure the bell goes quiet. */
function addVoice(bell: BellSound, pool: BellPool, state: AdapterState): Voice | null {
  try {
    const voice: Voice = { sound: createBellPlayer(bell), startedSeq: -1 };
    pool.voices.push(voice);
    return voice;
  } catch {
    markFailed(pool);
    state.report();
    return null;
  }
}

function markFailed(pool: BellPool): void {
  if (pool.failed) return;
  pool.failed = true;
  reportDiagnostic('audio_cue_unavailable');
}

/**
 * The voice a new strike of `bell` should use: an idle one if any, else a new
 * one while under {@link MAX_VOICES_PER_BELL}, else the ring that started first.
 */
function voiceFor(bell: BellSound, pool: BellPool, state: AdapterState): Voice | null {
  const idle = pool.voices.find((voice) => voice.sound.playing !== true);
  if (idle) return idle;
  if (pool.voices.length < MAX_VOICES_PER_BELL) return addVoice(bell, pool, state);
  return pool.voices.reduce((oldest, voice) =>
    voice.startedSeq < oldest.startedSeq ? voice : oldest,
  );
}

async function playCue(
  kind: CueKind,
  requested: BellSound | undefined,
  state: AdapterState,
): Promise<void> {
  if (kind === 'metronome_tick' || state.disposed) return;
  const bell = resolveBellSound(requested, CUE_PLACES[kind]);
  const pool = state.pools.get(bell);
  if (!pool || pool.failed) return;
  const voice = voiceFor(bell, pool, state);
  if (!voice) return;
  try {
    voice.startedSeq = state.seq;
    state.seq += 1;
    await voice.sound.seekTo(0);
    voice.sound.play();
    // Not marked failed: a refused autoplay can be allowed on a later play
    // (after a user gesture), so the bell keeps trying.
    if (playbackRefused(voice.sound)) state.report();
  } catch {
    markFailed(pool);
    state.report();
  }
}

/**
 * Release every player. One still ringing — the closing bell, typically — is
 * released only once its recording would have ended, so leaving the session
 * never cuts a bell off mid-ring.
 */
function disposeAll(state: AdapterState): void {
  state.disposed = true;
  for (const [bell, pool] of state.pools) {
    for (const voice of pool.voices) releaseWhenQuiet(voice.sound, bell);
    pool.voices = [];
  }
}
