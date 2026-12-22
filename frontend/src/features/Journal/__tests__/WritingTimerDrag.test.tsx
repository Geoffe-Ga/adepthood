/* eslint-env jest */
/**
 * Dragging the running writing timer aside (#3132). Layout is the browser
 * lane's to prove (``journal-timer-drag.browser.e2e``); here the boxes are
 * given, and what is under test is what each press, move and key does with them.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { act, fireEvent, render } from '@testing-library/react-native';
import React from 'react';
import { Platform, StyleSheet } from 'react-native';

import { DRAG_KEY_STEP, clampOffset } from '../useTimerDrag';
import type { Box } from '../webBox';
import WritingTimer from '../WritingTimer';

import { touchTarget } from '@/design/tokens';

const mockPillBox = jest.fn<() => Box | null>();
jest.mock('../webBox', () => ({
  webBoxOf: () => mockPillBox(),
  webContainerBoxOf: () => null,
}));

const HANDLE = 'writing-timer-drag-handle';
const PILL = 'writing-timer-pill';
/** The pill docked at the trailing edge of a 1280x720 screen under a 64px header. */
const REST: Box = { left: 1098, top: 460, right: 1142, bottom: 636 };
const SCREEN: Box = { left: 0, top: 64, right: 1280, bottom: 720 };

const originalOS = Platform.OS;
function setPlatform(os: typeof Platform.OS): void {
  Object.defineProperty(Platform, 'OS', { configurable: true, get: () => os });
}

const at = (pageX: number, pageY: number) => ({ nativeEvent: { pageX, pageY } });

interface Translation {
  x: number;
  y: number;
}

type View = ReturnType<typeof render>;

function translation(view: View): Translation | null {
  const { transform } = StyleSheet.flatten(view.getByTestId(PILL).props.style) as {
    transform?: { translateX?: number; translateY?: number }[];
  };
  if (transform === undefined) return null;
  return {
    x: transform.find((part) => part.translateX !== undefined)?.translateX ?? 0,
    y: transform.find((part) => part.translateY !== undefined)?.translateY ?? 0,
  };
}

/** The pill's live box is its rail box moved by whatever it has been dragged. */
function measureFromTranslation(view: View): void {
  mockPillBox.mockImplementation(() => {
    const { x, y } = translation(view) ?? { x: 0, y: 0 };
    return {
      left: REST.left + x,
      top: REST.top + y,
      right: REST.right + x,
      bottom: REST.bottom + y,
    };
  });
}

function startSession(): View {
  const view = render(<WritingTimer onComplete={jest.fn()} dragBounds={() => SCREEN} />);
  fireEvent.press(view.getByTestId('writing-timer-start'));
  measureFromTranslation(view);
  return view;
}

function drag(view: View, from: [number, number], ...path: [number, number][]): void {
  const handle = view.getByTestId(HANDLE);
  act(() => {
    handle.props.onResponderGrant(at(...from));
    for (const point of path) handle.props.onResponderMove(at(...point));
    handle.props.onResponderRelease(at(...(path.at(-1) ?? from)));
  });
}

beforeEach(() => {
  jest.useFakeTimers();
  setPlatform('web');
  mockPillBox.mockReset().mockReturnValue(REST);
});

afterEach(() => {
  setPlatform(originalOS);
  jest.useRealTimers();
});

describe('the drag handle', () => {
  it('appears once a session runs, named and at the touch floor, and not before', () => {
    const view = render(<WritingTimer onComplete={jest.fn()} />);
    expect(view.queryByTestId(HANDLE)).toBeNull();

    fireEvent.press(view.getByTestId('writing-timer-start'));

    const handle = view.getByTestId(HANDLE);
    expect(handle.props.accessibilityLabel).toBe('Move the timer');
    const style = StyleSheet.flatten(handle.props.style);
    expect(style.width).toBeGreaterThanOrEqual(touchTarget.minimum);
    expect(style.height).toBeGreaterThanOrEqual(touchTarget.minimum);
  });

  it('stays through a pause, which is still a session', () => {
    const view = startSession();
    fireEvent.press(view.getByTestId('writing-timer-pause'));
    expect(view.queryByTestId(HANDLE)).not.toBeNull();
  });

  it('keeps its pointer from scrolling or selecting the page under it', () => {
    const style = StyleSheet.flatten(startSession().getByTestId(HANDLE).props.style);
    expect(style).toMatchObject({ touchAction: 'none', userSelect: 'none' });
  });

  it.each(['ios', 'android'] as const)('is absent on %s, where the rail stays fixed', (os) => {
    setPlatform(os);
    const view = render(<WritingTimer onComplete={jest.fn()} />);
    fireEvent.press(view.getByTestId('writing-timer-start'));

    expect(view.queryByTestId(HANDLE)).toBeNull();
    expect(translation(view)).toBeNull();
  });
});

describe('dragging', () => {
  it('moves the pill with the pointer and leaves it where it was dropped', () => {
    const view = startSession();
    drag(view, [1120, 480], [1000, 470], [820, 400]);
    expect(translation(view)).toEqual({ x: -300, y: -80 });
  });

  it('starts the next drag from where the last one ended', () => {
    const view = startSession();
    drag(view, [1120, 480], [820, 400]);
    drag(view, [820, 400], [920, 420]);
    expect(translation(view)).toEqual({ x: -200, y: -60 });
  });

  it('claims the press and keeps it, so nothing takes the drag over midway', () => {
    const handle = startSession().getByTestId(HANDLE);
    expect(handle.props.onStartShouldSetResponder()).toBe(true);
    expect(handle.props.onResponderTerminationRequest()).toBe(false);
  });

  it('treats a press that barely moves as a tap, which moves nothing', () => {
    const view = startSession();
    drag(view, [1120, 480], [1123, 482]);
    expect(translation(view)).toEqual({ x: 0, y: 0 });
  });

  it('follows the pointer back to where it began once a drag is under way', () => {
    const view = startSession();
    drag(view, [1120, 480], [1000, 480], [1119, 480]);
    expect(translation(view)).toEqual({ x: -1, y: 0 });
  });

  it('stops at every edge of the screen, header excluded', () => {
    const view = startSession();
    drag(view, [1120, 480], [-5000, -5000]);
    expect(translation(view)).toEqual({ x: -REST.left, y: SCREEN.top - REST.top });
    drag(view, [0, 80], [9000, 9000]);
    expect(translation(view)).toEqual({
      x: SCREEN.right - REST.right,
      y: SCREEN.bottom - REST.bottom,
    });
  });

  it('ignores a move with no press behind it, including after a termination', () => {
    const view = startSession();
    const handle = view.getByTestId(HANDLE);
    act(() => {
      handle.props.onResponderMove(at(10, 10));
      handle.props.onResponderGrant(at(1120, 480));
      handle.props.onResponderTerminate(at(1120, 480));
      handle.props.onResponderMove(at(10, 10));
    });
    expect(translation(view)).toEqual({ x: 0, y: 0 });
  });

  it('moves nothing when the pill cannot be measured', () => {
    const view = startSession();
    mockPillBox.mockReturnValue(null);
    drag(view, [1120, 480], [820, 400]);
    expect(translation(view)).toEqual({ x: 0, y: 0 });
  });

  it('is back on its rail for the next session', () => {
    const view = startSession();
    drag(view, [1120, 480], [820, 400]);
    fireEvent.press(view.getByTestId('writing-timer-stop'));
    expect(translation(view)).toBeNull();

    fireEvent.press(view.getByTestId('writing-timer-compact'));
    fireEvent.press(view.getByTestId('writing-timer-start'));
    expect(translation(view)).toEqual({ x: 0, y: 0 });
  });
});

describe('the keyboard', () => {
  it.each([
    ['ArrowLeft', { x: -DRAG_KEY_STEP, y: 0 }],
    ['ArrowRight', { x: DRAG_KEY_STEP, y: 0 }],
    ['ArrowUp', { x: 0, y: -DRAG_KEY_STEP }],
    ['ArrowDown', { x: 0, y: DRAG_KEY_STEP }],
  ])('%s moves the pill one step without scrolling the page', (key, expected) => {
    const view = startSession();
    const preventDefault = jest.fn();
    act(() => view.getByTestId(HANDLE).props.onKeyDown({ key, preventDefault }));
    expect(translation(view)).toEqual(expected);
    expect(preventDefault).toHaveBeenCalledTimes(1);
  });

  it('leaves every other key alone', () => {
    const view = startSession();
    const preventDefault = jest.fn();
    act(() => view.getByTestId(HANDLE).props.onKeyDown({ key: 'Tab', preventDefault }));
    expect(translation(view)).toEqual({ x: 0, y: 0 });
    expect(preventDefault).not.toHaveBeenCalled();
  });
});

describe('a window that shrinks under a dragged pill', () => {
  it('brings the pill back into view', () => {
    const rn = require('react-native');
    const size = { width: 1280, height: 720, scale: 1, fontScale: 1 };
    const spy = jest.spyOn(rn, 'useWindowDimensions').mockImplementation(() => size);
    let bounds = SCREEN;
    try {
      const timer = <WritingTimer onComplete={jest.fn()} dragBounds={() => bounds} />;
      const view = render(timer);
      fireEvent.press(view.getByTestId('writing-timer-start'));
      measureFromTranslation(view);
      drag(view, [1120, 480], [1250, 480]);
      expect(translation(view)).toEqual({ x: 130, y: 0 });

      size.width = 1240;
      bounds = { ...SCREEN, right: 1240 };
      view.rerender(<WritingTimer onComplete={jest.fn()} dragBounds={() => bounds} />);

      expect(translation(view)).toEqual({ x: 1240 - REST.right, y: 0 });
    } finally {
      spy.mockRestore();
    }
  });
});

describe('clampOffset', () => {
  it('keeps the handle’s corner in view when the pill is larger than its bounds', () => {
    const tiny: Box = { left: 0, top: 0, right: 20, bottom: 20 };
    const pill: Box = { left: 5, top: 5, right: 105, bottom: 105 };
    expect(clampOffset(pill, tiny, { x: 50, y: 50 })).toEqual({ x: -5, y: -5 });
  });
});
