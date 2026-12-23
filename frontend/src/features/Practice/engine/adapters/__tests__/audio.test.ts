import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createAudioPlayer } from 'expo-audio';
import type { setAudioModeAsync } from 'expo-audio';

import { BELL_LENGTH_SECONDS, BELL_SOUNDS, DEFAULT_BELL_SOUND } from '../../bells';
import type { BellSound, CueKind } from '../../types';
import {
  MAX_VOICES_PER_BELL,
  createExpoAudioAdapter,
  createNoopAudioAdapter,
  remainingRingMs,
} from '../audio';
import { BELL_ASSETS } from '../bellAssets';

const mockedCreatePlayer = createAudioPlayer as jest.MockedFunction<typeof createAudioPlayer>;

/** Flush the microtasks a play awaits. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

interface FakePlayer {
  asset: unknown;
  playing: boolean;
  currentTime: number;
  duration: number;
  seekTo: jest.Mock<(seconds: number) => Promise<void>>;
  play: jest.Mock<() => void>;
  remove: jest.Mock<() => void>;
}

/**
 * Every createAudioPlayer call returns a distinct fake that remembers which
 * asset it was given and flips to `playing` when played, as expo-audio does.
 */
function mockPlayers(): FakePlayer[] {
  const created: FakePlayer[] = [];
  mockedCreatePlayer.mockImplementation((asset) => {
    const player: FakePlayer = {
      asset: asset as unknown,
      playing: false,
      currentTime: 0,
      duration: 0,
      seekTo: jest.fn<(seconds: number) => Promise<void>>().mockResolvedValue(undefined),
      play: jest.fn<() => void>(),
      remove: jest.fn<() => void>(),
    };
    player.play.mockImplementation(() => {
      player.playing = true;
    });
    created.push(player);
    // Returned, not resolved: createAudioPlayer is synchronous.
    return player as unknown as ReturnType<typeof createAudioPlayer>;
  });
  return created;
}

const playedAssets = (created: readonly FakePlayer[]): unknown[] =>
  created.filter((player) => player.play.mock.calls.length > 0).map((player) => player.asset);

const playersOf = (created: readonly FakePlayer[], bell: BellSound): FakePlayer[] =>
  created.filter((player) => player.asset === BELL_ASSETS[bell]);

describe('createNoopAudioAdapter', () => {
  it('returns an adapter that resolves play without throwing and supports dispose', () => {
    const adapter = createNoopAudioAdapter();
    expect(() => adapter.play('start_bell')).not.toThrow();
    expect(() => adapter.dispose?.()).not.toThrow();
  });
});

describe('createExpoAudioAdapter', () => {
  let warnSpy: jest.SpiedFunction<typeof console.warn>;

  beforeEach(() => {
    warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    mockedCreatePlayer.mockReset();
  });

  afterEach(() => {
    warnSpy.mockRestore();
    jest.useRealTimers();
  });

  it('builds one player per recorded bell, each from its own bundled file', () => {
    const created = mockPlayers();
    createExpoAudioAdapter();

    // Not a data URI and not a shared placeholder: five distinct bundled files.
    expect(created.map((player) => player.asset)).toEqual(
      BELL_SOUNDS.map((bell) => BELL_ASSETS[bell]),
    );
    expect(new Set(created.map((player) => JSON.stringify(player.asset))).size).toBe(
      BELL_SOUNDS.length,
    );
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it('rings exactly the bell each cue names', async () => {
    const created = mockPlayers();
    const adapter = createExpoAudioAdapter();

    for (const bell of BELL_SOUNDS) {
      for (const player of created) player.play.mockClear();
      await adapter.play('interval_bell', bell);
      expect(playedAssets(created)).toEqual([BELL_ASSETS[bell]]);
    }
  });

  it.each<[CueKind, BellSound]>([
    ['start_bell', DEFAULT_BELL_SOUND.start],
    ['halfway_bell', DEFAULT_BELL_SOUND.halfway],
    ['interval_bell', DEFAULT_BELL_SOUND.interval],
    ['end_bell', DEFAULT_BELL_SOUND.end],
  ])('rings the default bell for a %s that names none', async (kind, bell) => {
    const created = mockPlayers();
    const adapter = createExpoAudioAdapter();

    await adapter.play(kind);
    expect(playedAssets(created)).toEqual([BELL_ASSETS[bell]]);
  });

  it('gives the closing bell a different default from every other place', () => {
    // "Was that an interval or the end?" is the one question a meditation timer
    // owes its user; with defaults alone the end must never sound like a strike.
    const { end, ...others } = DEFAULT_BELL_SOUND;
    expect(Object.values(others)).not.toContain(end);
  });

  it('restarts a bell from its strike: seek to zero, then play', async () => {
    const created = mockPlayers();
    const adapter = createExpoAudioAdapter();

    await adapter.play('end_bell', 'gong');
    const [gong] = playersOf(created, 'gong');
    expect(gong?.seekTo).toHaveBeenCalledWith(0);
    expect(gong?.play).toHaveBeenCalledTimes(1);
    const seekOrder = gong?.seekTo.mock.invocationCallOrder[0] ?? 0;
    const playOrder = gong?.play.mock.invocationCallOrder[0] ?? 0;
    expect(seekOrder).toBeLessThan(playOrder);
  });

  it('keeps the metronome tick silent without warning', async () => {
    const created = mockPlayers();
    const adapter = createExpoAudioAdapter();

    await adapter.play('metronome_tick');
    expect(playedAssets(created)).toEqual([]);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  describe('overlapping rings', () => {
    it('lets a ring continue when the same bell strikes again', async () => {
      const created = mockPlayers();
      const adapter = createExpoAudioAdapter();

      await adapter.play('interval_bell', 'gong');
      await adapter.play('interval_bell', 'gong');

      const gongs = playersOf(created, 'gong');
      // A second player, rather than seeking the first back to its strike.
      expect(gongs).toHaveLength(2);
      expect(gongs.map((player) => player.play.mock.calls.length)).toEqual([1, 1]);
    });

    it('reuses a player once its ring has ended', async () => {
      const created = mockPlayers();
      const adapter = createExpoAudioAdapter();

      await adapter.play('interval_bell', 'tingsha');
      const [first] = playersOf(created, 'tingsha');
      if (!first) throw new Error('no tingsha player');
      first.playing = false;
      await adapter.play('interval_bell', 'tingsha');

      expect(playersOf(created, 'tingsha')).toHaveLength(1);
      expect(first.play).toHaveBeenCalledTimes(2);
    });

    it(`restarts the oldest ring once ${MAX_VOICES_PER_BELL} are sounding`, async () => {
      const created = mockPlayers();
      const adapter = createExpoAudioAdapter();

      for (let strike = 0; strike <= MAX_VOICES_PER_BELL; strike += 1) {
        await adapter.play('interval_bell', 'singing_bowl');
      }

      const bowls = playersOf(created, 'singing_bowl');
      expect(bowls).toHaveLength(MAX_VOICES_PER_BELL);
      // The first-started voice took the extra strike.
      expect(bowls.map((player) => player.play.mock.calls.length)).toEqual([2, 1, 1]);
    });
  });

  describe('dispose', () => {
    it('releases silent players at once', () => {
      const created = mockPlayers();
      const adapter = createExpoAudioAdapter();

      adapter.dispose?.();
      for (const player of created) expect(player.remove).toHaveBeenCalledTimes(1);
    });

    it('lets a bell still ringing finish before releasing it', async () => {
      jest.useFakeTimers();
      const created = mockPlayers();
      const adapter = createExpoAudioAdapter();
      await adapter.play('end_bell', 'singing_bowl');
      const [bowl] = playersOf(created, 'singing_bowl');
      if (!bowl) throw new Error('no bowl player');
      bowl.currentTime = 2;
      bowl.duration = BELL_LENGTH_SECONDS.singing_bowl;

      adapter.dispose?.();
      expect(bowl.remove).not.toHaveBeenCalled();
      jest.advanceTimersByTime(remainingRingMs(bowl, 'singing_bowl') - 1);
      expect(bowl.remove).not.toHaveBeenCalled();
      jest.advanceTimersByTime(1);
      expect(bowl.remove).toHaveBeenCalledTimes(1);
    });

    it('rings nothing after dispose', async () => {
      const created = mockPlayers();
      const adapter = createExpoAudioAdapter();
      adapter.dispose?.();

      await adapter.play('start_bell');
      expect(playedAssets(created)).toEqual([]);
    });
  });

  describe('remainingRingMs', () => {
    const sound = (duration: number, currentTime: number) => ({
      seekTo: async () => undefined,
      play: () => undefined,
      remove: () => undefined,
      duration,
      currentTime,
    });

    it("falls back to the recording's known length before the player reports one", () => {
      expect(remainingRingMs(sound(Number.NaN, 0), 'gong')).toBeGreaterThanOrEqual(
        BELL_LENGTH_SECONDS.gong * 1000,
      );
    });

    it('never schedules past the end of the recording', () => {
      expect(remainingRingMs(sound(10, 25), 'gong')).toBeLessThan(1000);
    });
  });

  describe('failures', () => {
    it('goes quiet for a bell whose player cannot be built, and warns once', async () => {
      const created = mockPlayers();
      const [firstBell] = BELL_SOUNDS;
      mockedCreatePlayer.mockImplementationOnce(() => {
        throw new Error('decode error');
      });
      const onUnavailable = jest.fn<() => void>();
      const adapter = createExpoAudioAdapter(onUnavailable);

      await adapter.play('start_bell', firstBell);
      await adapter.play('start_bell', firstBell);
      await settle();

      expect(warnSpy).toHaveBeenCalledTimes(1);
      expect(warnSpy.mock.calls[0]?.[0]).toBe('audio_cue_unavailable');
      expect(onUnavailable).toHaveBeenCalledTimes(1);
      // The other four bells still ring.
      await adapter.play('end_bell', 'gong');
      expect(playedAssets(created)).toEqual([BELL_ASSETS.gong]);
    });

    it('marks a bell failed when its play throws, suppressing further warns', async () => {
      const created = mockPlayers();
      const adapter = createExpoAudioAdapter();
      for (const player of playersOf(created, 'gong')) {
        player.seekTo.mockRejectedValue(new Error('decoder gone'));
      }

      await adapter.play('interval_bell', 'gong');
      await adapter.play('interval_bell', 'gong');
      expect(warnSpy).toHaveBeenCalledTimes(1);
    });

    it('reports a play that throws to onUnavailable exactly once', async () => {
      const created = mockPlayers();
      const onUnavailable = jest.fn<() => void>();
      const adapter = createExpoAudioAdapter(onUnavailable);
      for (const player of created) player.seekTo.mockRejectedValue(new Error('decoder gone'));

      await adapter.play('start_bell');
      await adapter.play('halfway_bell');
      await settle();

      expect(onUnavailable).toHaveBeenCalledTimes(1);
    });
  });

  it('enables playback in silent mode once, however many adapters are built', async () => {
    // `audioSessionConfigured` is module-level state that outlives an `it()`,
    // while `clearMocks` wipes the call record -- so rebuild the module here.
    jest.resetModules();
    const freshAudio = require('../audio') as {
      createExpoAudioAdapter: typeof createExpoAudioAdapter;
    };
    const freshExpoAudio = require('expo-audio') as {
      setAudioModeAsync: jest.MockedFunction<typeof setAudioModeAsync>;
    };

    freshAudio.createExpoAudioAdapter();
    freshAudio.createExpoAudioAdapter();
    await settle();

    // Without playsInSilentMode a meditation app is inaudible in exactly the
    // device state its users are most likely to be in: ringer switch silent.
    expect(freshExpoAudio.setAudioModeAsync).toHaveBeenCalledTimes(1);
    expect(freshExpoAudio.setAudioModeAsync).toHaveBeenCalledWith(
      expect.objectContaining({ playsInSilentMode: true }),
    );
  });

  it('warns rather than rejecting when the audio session cannot be configured', async () => {
    jest.resetModules();
    const freshExpoAudio = require('expo-audio') as {
      setAudioModeAsync: jest.MockedFunction<typeof setAudioModeAsync>;
    };
    freshExpoAudio.setAudioModeAsync.mockRejectedValueOnce(new Error('PRIVATE_AUDIO_CANARY'));
    const freshAudio = require('../audio') as {
      createExpoAudioAdapter: typeof createExpoAudioAdapter;
    };

    freshAudio.createExpoAudioAdapter();
    await settle();

    expect(warnSpy).toHaveBeenCalledWith('audio_session_failed');
    for (const call of warnSpy.mock.calls) {
      for (const arg of call) {
        expect(arg).not.toBeInstanceOf(Error);
        expect(String(arg)).not.toContain('PRIVATE_AUDIO_CANARY');
      }
    }
  });
});
