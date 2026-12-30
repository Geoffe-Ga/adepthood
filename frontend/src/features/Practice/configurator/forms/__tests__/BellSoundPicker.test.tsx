import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render } from '@testing-library/react-native';
import { createAudioPlayer } from 'expo-audio';
import React from 'react';

import { BELL_ASSETS } from '../../../engine/adapters/bellAssets';
import {
  BELL_LABELS,
  BELL_LENGTH_SECONDS,
  BELL_SOUNDS,
  type BellSound,
} from '../../../engine/bells';
import type {
  CardMeditationConfig,
  IntervalBellConfig,
  MeditationTimerConfig,
  TarotConfig,
} from '../../../engine/types';
import { BellSoundPicker } from '../BellSoundPicker';
import CardMeditationForm from '../CardMeditationForm';
import IntervalBellForm from '../IntervalBellForm';
import MeditationTimerForm from '../MeditationTimerForm';
import TarotForm from '../TarotForm';

const mockedCreatePlayer = createAudioPlayer as jest.MockedFunction<typeof createAudioPlayer>;

interface FakePlayer {
  asset: unknown;
  seekTo: jest.Mock<(seconds: number) => Promise<void>>;
  play: jest.Mock<() => void>;
  pause: jest.Mock<() => void>;
  remove: jest.Mock<() => void>;
}

function mockPlayers(): FakePlayer[] {
  const created: FakePlayer[] = [];
  mockedCreatePlayer.mockImplementation((asset) => {
    const player: FakePlayer = {
      asset: asset as unknown,
      seekTo: jest.fn<(seconds: number) => Promise<void>>().mockResolvedValue(undefined),
      play: jest.fn<() => void>(),
      pause: jest.fn<() => void>(),
      remove: jest.fn<() => void>(),
    };
    created.push(player);
    return player as unknown as ReturnType<typeof createAudioPlayer>;
  });
  return created;
}

const playerOf = (created: readonly FakePlayer[], bell: BellSound): FakePlayer | undefined =>
  created.find((player) => player.asset === BELL_ASSETS[bell]);

/** Press a preview button and let its seek resolve. */
async function pressPreview(press: () => void): Promise<void> {
  await act(async () => {
    press();
    await Promise.resolve();
  });
}

function renderPicker(value: BellSound | undefined = undefined) {
  const onChange = jest.fn<(next: BellSound) => void>();
  const utils = render(
    <BellSoundPicker
      label="End bell sound"
      value={value}
      place="end"
      onChange={onChange}
      testID="pick"
    />,
  );
  return { ...utils, onChange };
}

describe('BellSoundPicker', () => {
  beforeEach(() => {
    mockedCreatePlayer.mockReset();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it("shows the place's default bell when none is chosen", () => {
    const { getByTestId } = renderPicker();
    expect(getByTestId('pick-value').props.children).toBe(BELL_LABELS.singing_bowl);
  });

  it('shows the bell a retired tone now means', () => {
    const { getByTestId } = renderPicker('chime' as BellSound);
    expect(getByTestId('pick-value').props.children).toBe(BELL_LABELS.tingsha);
  });

  it('lists all five bells, each with its own preview, once opened', () => {
    const { getByTestId, queryByTestId } = renderPicker('gong');
    expect(queryByTestId('pick-options')).toBeNull();

    fireEvent.press(getByTestId('pick-trigger'));
    for (const bell of BELL_SOUNDS) {
      expect(getByTestId(`pick-option-${bell}`)).toBeTruthy();
      expect(getByTestId(`pick-preview-${bell}`)).toBeTruthy();
    }
    expect(getByTestId('pick-option-gong').props.accessibilityState).toEqual({ selected: true });
  });

  it('chooses a bell and closes', () => {
    const { getByTestId, queryByTestId, onChange } = renderPicker();
    fireEvent.press(getByTestId('pick-trigger'));
    fireEvent.press(getByTestId('pick-option-tibetan_bell'));

    expect(onChange).toHaveBeenCalledWith('tibetan_bell');
    expect(queryByTestId('pick-options')).toBeNull();
  });

  it('previews a bell from its strike without choosing it', async () => {
    const created = mockPlayers();
    const { getByTestId, onChange, unmount } = renderPicker();
    fireEvent.press(getByTestId('pick-trigger'));

    await pressPreview(() => fireEvent.press(getByTestId('pick-preview-gong')));

    const gong = playerOf(created, 'gong');
    expect(gong?.seekTo).toHaveBeenCalledWith(0);
    expect(gong?.play).toHaveBeenCalledTimes(1);
    expect(onChange).not.toHaveBeenCalled();
    expect(getByTestId('pick-preview-gong').props.accessibilityLabel).toBe('Stop Gong');
    unmount();
  });

  it('plays one preview at a time and stops on a second press', async () => {
    const created = mockPlayers();
    const { getByTestId, unmount } = renderPicker();
    fireEvent.press(getByTestId('pick-trigger'));

    await pressPreview(() => fireEvent.press(getByTestId('pick-preview-gong')));
    await pressPreview(() => fireEvent.press(getByTestId('pick-preview-tingsha')));
    expect(playerOf(created, 'gong')?.pause).toHaveBeenCalledTimes(1);
    expect(playerOf(created, 'tingsha')?.play).toHaveBeenCalledTimes(1);

    await pressPreview(() => fireEvent.press(getByTestId('pick-preview-tingsha')));
    expect(playerOf(created, 'tingsha')?.pause).toHaveBeenCalledTimes(1);
    expect(getByTestId('pick-preview-tingsha').props.accessibilityLabel).toBe('Listen to Tingsha');
    unmount();
  });

  it('shows the preview as stopped once the recording has rung out', async () => {
    jest.useFakeTimers();
    mockPlayers();
    const { getByTestId, unmount } = renderPicker();
    fireEvent.press(getByTestId('pick-trigger'));

    await pressPreview(() => fireEvent.press(getByTestId('pick-preview-tingsha')));
    expect(getByTestId('pick-preview-tingsha').props.accessibilityLabel).toBe('Stop Tingsha');
    act(() => jest.advanceTimersByTime(BELL_LENGTH_SECONDS.tingsha * 1000));
    expect(getByTestId('pick-preview-tingsha').props.accessibilityLabel).toBe('Listen to Tingsha');
    unmount();
  });

  it('stops the preview and releases its players when the picker closes', async () => {
    const created = mockPlayers();
    const { getByTestId, unmount } = renderPicker();
    fireEvent.press(getByTestId('pick-trigger'));
    await pressPreview(() => fireEvent.press(getByTestId('pick-preview-gong')));

    unmount();
    const gong = playerOf(created, 'gong');
    expect(gong?.pause).toHaveBeenCalledTimes(1);
    expect(gong?.remove).toHaveBeenCalledTimes(1);
  });

  it('builds no player until someone listens', () => {
    mockPlayers();
    const { getByTestId, unmount } = renderPicker();
    fireEvent.press(getByTestId('pick-trigger'));
    expect(mockedCreatePlayer).not.toHaveBeenCalled();
    unmount();
  });
});

describe('every place a bell rings offers the picker', () => {
  it('meditation timer: start, halfway and end, each only while that bell is on', () => {
    const value: MeditationTimerConfig = { mode: 'meditation_timer', duration_minutes: 10 };
    const onChange = jest.fn();
    const { getByTestId, queryByTestId, rerender } = render(
      <MeditationTimerForm value={value} onChange={onChange} />,
    );
    expect(getByTestId('meditation-timer-start-bell-sound')).toBeTruthy();
    expect(getByTestId('meditation-timer-end-bell-sound')).toBeTruthy();
    expect(queryByTestId('meditation-timer-halfway-bell-sound')).toBeNull();

    fireEvent.press(getByTestId('meditation-timer-end-bell-sound-trigger'));
    fireEvent.press(getByTestId('meditation-timer-end-bell-sound-option-gong'));
    expect(onChange).toHaveBeenCalledWith({ ...value, end_bell_sound: 'gong' });

    rerender(
      <MeditationTimerForm
        value={{ ...value, halfway_bell: true, start_bell: false }}
        onChange={onChange}
      />,
    );
    expect(getByTestId('meditation-timer-halfway-bell-sound')).toBeTruthy();
    expect(queryByTestId('meditation-timer-start-bell-sound')).toBeNull();
  });

  it('interval bell: opening, interval and closing bells', () => {
    const value: IntervalBellConfig = {
      mode: 'interval_bell',
      duration_minutes: 20,
      interval_minutes: 5,
      bell_tone: 'tibetan_bell',
    };
    const onChange = jest.fn();
    const { getByTestId } = render(<IntervalBellForm value={value} onChange={onChange} />);

    fireEvent.press(getByTestId('interval-bell-start-bell-sound-trigger'));
    fireEvent.press(getByTestId('interval-bell-start-bell-sound-option-tingsha'));
    expect(onChange).toHaveBeenCalledWith({ ...value, start_bell_sound: 'tingsha' });

    fireEvent.press(getByTestId('interval-bell-end-bell-sound-trigger'));
    fireEvent.press(getByTestId('interval-bell-end-bell-sound-option-gong'));
    expect(onChange).toHaveBeenCalledWith({ ...value, end_bell_sound: 'gong' });
  });

  it('tarot: the closing bell', () => {
    const value: TarotConfig = { mode: 'tarot', deck: 'major_arcana' };
    const onChange = jest.fn();
    const { getByTestId } = render(<TarotForm value={value} onChange={onChange} />);

    fireEvent.press(getByTestId('tarot-end-bell-sound-trigger'));
    fireEvent.press(getByTestId('tarot-end-bell-sound-option-meditation_bell'));
    expect(onChange).toHaveBeenCalledWith({ ...value, end_bell_sound: 'meditation_bell' });
  });

  it('card meditation: the closing bell, under Advanced', () => {
    const value: CardMeditationConfig = { mode: 'card_meditation', deck_id: 'rws' };
    const onChange = jest.fn();
    const { getByTestId } = render(<CardMeditationForm value={value} onChange={onChange} />);

    fireEvent.press(getByTestId('card-meditation-advanced-toggle'));
    fireEvent.press(getByTestId('card-meditation-end-bell-sound-trigger'));
    fireEvent.press(getByTestId('card-meditation-end-bell-sound-option-tingsha'));
    expect(onChange).toHaveBeenCalledWith({ ...value, end_bell_sound: 'tingsha' });
  });
});
