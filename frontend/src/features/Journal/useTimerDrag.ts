/**
 * Drag the running writing timer out of the way of the writing (#3132).
 *
 * The plain responder system and one ``Animated.ValueXY``, as the Map's lens
 * does it (``useLensDrag``): no gesture root is mounted anywhere in the app.
 * The value is an OFFSET from the rail the timer docks on, not a position, so
 * the rail stays the one place its resting spot is decided and "back to the
 * rail" is simply zero.
 *
 * Web only. Native keeps the fixed rail, so the handle is never drawn there.
 * The position belongs to one session: it is held here, never stored, and
 * clears when the session ends.
 */
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import { Animated, Platform, useWindowDimensions } from 'react-native';
import type { GestureResponderEvent, View } from 'react-native';

import { webBoxOf, type Box } from './webBox';

import { SPACING } from '@/design/tokens';
import { DRAG_TAP_SLOP } from '@/features/Map/magnifierGeometry';

export interface Offset {
  x: number;
  y: number;
}

const RAIL: Offset = { x: 0, y: 0 };

/** How far one arrow press moves the timer. */
export const DRAG_KEY_STEP = SPACING.xl;

const KEY_MOVES: Readonly<Record<string, Offset>> = {
  ArrowLeft: { x: -DRAG_KEY_STEP, y: 0 },
  ArrowRight: { x: DRAG_KEY_STEP, y: 0 },
  ArrowUp: { x: 0, y: -DRAG_KEY_STEP },
  ArrowDown: { x: 0, y: DRAG_KEY_STEP },
};

/** ``wanted`` held between ``low`` and ``high``; ``low`` wins when they cross. */
function clampAxis(wanted: number, low: number, high: number): number {
  return Math.max(low, Math.min(high, wanted));
}

/**
 * The nearest offset to ``wanted`` that keeps the whole pill inside ``bounds``.
 *
 * ``rest`` is the pill's box on its rail. A pill larger than its bounds keeps
 * its top-left corner, where the handle is, in reach.
 */
export function clampOffset(rest: Box, bounds: Box, wanted: Offset): Offset {
  return {
    x: clampAxis(wanted.x, bounds.left - rest.left, bounds.right - rest.right),
    y: clampAxis(wanted.y, bounds.top - rest.top, bounds.bottom - rest.bottom),
  };
}

/** Where the pill would sit at offset zero, and how far it may travel from there. */
interface Travel {
  rest: Box;
  bounds: Box;
}

/** One press on the handle, from grant to release. */
interface Press {
  pageX: number;
  pageY: number;
  from: Offset;
  travel: Travel | null;
  moved: boolean;
}

interface KeyPress {
  key: string;
  preventDefault: () => void;
}

/** What the handle spreads onto its view: the responder, and the keyboard's way to do the same. */
export interface TimerDragHandlers {
  onStartShouldSetResponder: () => boolean;
  onResponderTerminationRequest: () => boolean;
  onResponderGrant: (_event: GestureResponderEvent) => void;
  onResponderMove: (_event: GestureResponderEvent) => void;
  onResponderRelease: () => void;
  onResponderTerminate: () => void;
  onKeyDown: (_event: KeyPress) => void;
}

export interface TimerDrag {
  /** Whether the timer can be dragged now, and so whether to draw its handle. */
  enabled: boolean;
  offset: Animated.ValueXY;
  pillRef: RefObject<View | null>;
  handlers: TimerDragHandlers;
}

function shifted(box: Box, by: Offset): Box {
  return {
    left: box.left + by.x,
    top: box.top + by.y,
    right: box.right + by.x,
    bottom: box.bottom + by.y,
  };
}

/** The offset, and the one way to change it: measured, clamped, then drawn. */
function useClampedOffset(
  dragBounds: (() => Box | null) | undefined,
  pillRef: RefObject<View | null>,
) {
  const [offset] = useState(() => new Animated.ValueXY(RAIL));
  const at = useRef<Offset>(RAIL);
  const { width, height } = useWindowDimensions();

  const measure = useCallback((): Travel | null => {
    const now = webBoxOf(pillRef.current);
    if (now === null) return null;
    const bounds = dragBounds?.() ?? { left: 0, top: 0, right: width, bottom: height };
    return { rest: shifted(now, { x: -at.current.x, y: -at.current.y }), bounds };
  }, [dragBounds, height, pillRef, width]);

  const place = useCallback(
    (travel: Travel | null, wanted: Offset): void => {
      // Unmeasured, there is no saying where the edge is, so nothing moves.
      if (travel === null) return;
      at.current = clampOffset(travel.rest, travel.bounds, wanted);
      offset.setValue(at.current);
    },
    [offset],
  );

  const reset = useCallback((): void => {
    at.current = RAIL;
    offset.setValue(RAIL);
  }, [offset]);

  return { offset, at, measure, place, reset };
}

/**
 * The drag for one running session.
 *
 * ``running`` is any state but idle, a paused session included. ``dragBounds``
 * is the area the pill may travel; without one it is the window.
 */
export function useTimerDrag(running: boolean, dragBounds?: () => Box | null): TimerDrag {
  const enabled = running && Platform.OS === 'web';
  const pillRef = useRef<View | null>(null);
  const press = useRef<Press | null>(null);
  const { offset, at, measure, place, reset } = useClampedOffset(dragBounds, pillRef);

  // A session that ends hands the pill back to its rail before the next paint.
  useLayoutEffect(() => {
    if (enabled) return;
    press.current = null;
    reset();
  }, [enabled, reset]);

  // ``measure`` changes with the window: bring a pill left outside back into view.
  useLayoutEffect(() => {
    if (enabled && (at.current.x !== 0 || at.current.y !== 0)) place(measure(), at.current);
  }, [at, enabled, measure, place]);

  const handlers = useMemo((): TimerDragHandlers => {
    const end = (): void => {
      press.current = null;
    };
    return {
      onStartShouldSetResponder: () => true,
      onResponderTerminationRequest: () => false,
      onResponderGrant: ({ nativeEvent: { pageX, pageY } }) => {
        press.current = { pageX, pageY, from: at.current, travel: measure(), moved: false };
      },
      onResponderMove: ({ nativeEvent: { pageX, pageY } }) => {
        const held = press.current;
        if (held === null) return;
        const dx = pageX - held.pageX;
        const dy = pageY - held.pageY;
        // Within the slop it is still a tap, and a tap moves nothing.
        if (!held.moved && Math.hypot(dx, dy) < DRAG_TAP_SLOP) return;
        held.moved = true;
        place(held.travel, { x: held.from.x + dx, y: held.from.y + dy });
      },
      onResponderRelease: end,
      onResponderTerminate: end,
      onKeyDown: (event) => {
        const move = KEY_MOVES[event.key];
        if (move === undefined) return;
        // The arrows would otherwise scroll the page under the timer.
        event.preventDefault();
        place(measure(), { x: at.current.x + move.x, y: at.current.y + move.y });
      },
    };
  }, [at, measure, place]);

  return { enabled, offset, pillRef, handlers };
}
