/**
 * ``WritingTimer`` — the floating offer to write for a set length of time.
 *
 * Hosts the ritual engine, and is deliberately a leaf. The engine ticks ten
 * times a second, so whatever holds it re-renders ten times a second; putting
 * it inside the writing column would mean re-rendering both text fields and the
 * live word count under the writer's hands. Mounted instead as a screen-level
 * sibling, nothing but this pill repaints while a session runs.
 *
 * The session is bell-free on purpose: ``cuesForMeditation`` defaults
 * ``start_bell`` and ``end_bell`` to true, so a bare meditation config would
 * schedule a gong at 0:00 and again at the end. A writing page is not a
 * meditation cushion; all three flags are set false rather than left to the
 * silent default adapters to swallow.
 *
 * Stop is ``complete()``, never ``cancel()``: cancel resets to the initial
 * state and throws the elapsed time away, and a writer who stops early still
 * wrote for however long they wrote.
 */
import { GripVertical, Minus, Pause, Play, Square } from 'lucide-react-native';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Animated,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  useWindowDimensions,
  type ViewStyle,
} from 'react-native';

import {
  RESONANCE_BUTTON_CLEARANCE,
  WRITING_TIMER_PILL_PADDING_V,
  WRITING_TIMER_ROW_GAP,
  WRITING_TIMER_ROW_HEIGHT,
} from './JournalEntry.styles';
import { useTimerDrag, type TimerDrag } from './useTimerDrag';
import type { Box } from './webBox';
import type { WritingSessionResult } from './writingSession';
import {
  DEFAULT_WRITING_MINUTES,
  WRITING_DURATION_PRESET_MINUTES,
  toWritingSessionResult,
} from './writingSession';
import {
  WRITING_TIMER_A11Y_LABEL,
  WRITING_TIMER_MINIMIZE,
  WRITING_TIMER_MINIMIZE_A11Y,
  WRITING_TIMER_MOVE_A11Y,
  WRITING_TIMER_PAUSE,
  WRITING_TIMER_PAUSE_A11Y,
  WRITING_TIMER_PRESET_GROUP_LABEL,
  WRITING_TIMER_PRESET_UNIT,
  WRITING_TIMER_RESUME,
  WRITING_TIMER_RESUME_A11Y,
  WRITING_TIMER_START,
  WRITING_TIMER_START_A11Y,
  WRITING_TIMER_STOP,
  WRITING_TIMER_STOP_A11Y,
  writingTimerPresetA11yLabel,
  writingTimerPresetLabel,
} from './writingTimerCopy';
import type { TimerView } from './writingTimerView';
import { describeTimer, nextDurationMinutes } from './writingTimerView';

import { decorativeHidden } from '@/components/a11yHidden';
import {
  BORDER_RADIUS,
  SPACING,
  colors,
  editorialType,
  journalLayout,
  journalSheet,
  floatingChrome,
  touchTarget,
} from '@/design/tokens';
import type {
  EngineDeps,
  EngineStatus,
  MeditationTimerConfig,
  RitualControls,
} from '@/features/Practice/engine/types';
import { useRitualEngine } from '@/features/Practice/engine/useRitualEngine';

/** A stable empty deps object, so the default never changes identity per render. */
const NO_DEPS: EngineDeps = {};

const JOURNAL_SHEET_MAX_WIDTH = journalLayout.pageMaxWidth + journalLayout.marginColumnWidth;
const TIMER_DOCK_TRACK_MAX_WIDTH = JOURNAL_SHEET_MAX_WIDTH + 2 * (touchTarget.minimum + SPACING.sm);
const TIMER_DOCK_MIN_VIEWPORT_WIDTH = TIMER_DOCK_TRACK_MAX_WIDTH + 2 * SPACING.sm;
/** The preset grid's gap: the row's usual gap, and the rail's tighter one. */
const PRESET_GAP = SPACING.sm;
/**
 * The desktop rail is a margin's width: at the usual gap its four 44dp presets
 * leave no room for the unit, so the rail closes the gap rather than a target.
 */
const PRESET_GAP_RAIL = SPACING.xs;

/** A running timer stacks above every in-page surface, none of which passes 1 (#3132). */
const RUNNING_TIMER_LAYER = 2;

/**
 * The handle owns every pointer that lands on it: without ``touch-action`` a
 * finger drag scrolls the page underneath (#2657), and without ``user-select``
 * a mouse drag selects the writing it passes over. CSS passthrough that
 * ``ViewStyle`` does not name; the handle is only ever drawn on web.
 */
const DRAG_HANDLE_WEB_STYLE = {
  touchAction: 'none',
  userSelect: 'none',
  cursor: 'grab',
} as unknown as ViewStyle;

/**
 * A parent-held place to put the resting timer away (the journal's header icon).
 *
 * Where there is no desk-side rail to dock a minimized clock on (a phone, a
 * narrow window), a minimized pill would sit in the writing column's way. With
 * a stow, minimizing hides the timer entirely and the parent shows its own
 * icon; clearing ``stowed`` brings the full setter back.
 */
export interface WritingTimerStow {
  stowed: boolean;
  onStowedChange: (stowed: boolean) => void;
}

export interface WritingTimerProps {
  /** The length the timer opens at; the writer can change it before starting. */
  initialMinutes?: number;
  /**
   * Begin the session on mount instead of waiting for a tap.
   *
   * Set only when the page was OPENED in order to run this session — the
   * quick-launch from a saved practice — never as a default. A timer that
   * starts itself on a page the writer merely opened would be the page
   * deciding what they came to do.
   */
  autoStart?: boolean;
  /** Called once per finished session, however the session ended. */
  onComplete: (result: WritingSessionResult) => void;
  /** Called immediately before the first engine start changes the timer's presentation. */
  onStart?: () => void;
  /** The session surface already supplies the absolute floating band. */
  withinBand?: boolean;
  /** Put a resting, minimized timer away instead of leaving a pill (phone only). */
  stow?: WritingTimerStow;
  /** The area a running timer may be dragged within on web; the window without it. */
  dragBounds?: () => Box | null;
  /** The engine's clock and adapter seam; tests inject it, production does not. */
  deps?: EngineDeps;
}

/** One length, as a radio chip that shares its pair's width equally. */
function PresetChip({
  option,
  selected,
  onChoose,
}: {
  option: number;
  selected: boolean;
  onChoose: (next: number) => void;
}): React.JSX.Element {
  return (
    <TouchableOpacity
      style={[styles.preset, selected ? styles.presetSelected : null]}
      onPress={() => onChoose(option)}
      accessibilityRole="radio"
      accessibilityLabel={writingTimerPresetA11yLabel(option)}
      accessibilityState={{ selected }}
      testID={`writing-timer-preset-${option}`}
    >
      <Text style={styles.presetLabel}>{writingTimerPresetLabel(option)}</Text>
    </TouchableOpacity>
  );
}

/** The unit, said once after the numbers, in a trailing slot level with the last row. */
function PresetUnit(): React.JSX.Element {
  return (
    <View style={styles.presetUnitSlot}>
      <Text style={styles.presetUnit} {...decorativeHidden()} testID="writing-timer-preset-unit">
        {WRITING_TIMER_PRESET_UNIT}
      </Text>
    </View>
  );
}

/** The presets in pairs: the grid wraps a whole pair at a time, never a lone chip. */
const PRESET_PAIRS = [
  WRITING_DURATION_PRESET_MINUTES.slice(0, 2),
  WRITING_DURATION_PRESET_MINUTES.slice(2),
] as const;

/**
 * The four lengths, offered as an even grid while the timer is at rest.
 *
 * The presets sit in two pairs that grow equally from the same basis, and each
 * pair splits its width equally between its two chips. On one line that gives
 * four equal chips; when the row is too narrow (200% zoom on a phone, or
 * enlarged text in the rail) a whole pair wraps, both pairs stretch to the
 * full width, and the two rows share their column edges. Left to wrap chip by
 * chip, flexbox grew a short last line's chips to fill it, so 30 and 45 came
 * out narrower than 10 and 20 (#3403). The unit keeps a slot of its own after
 * the grid, at the trailing edge and level with the last row, so it never
 * squeezes a chip.
 */
function PresetRow({
  minutes,
  onChoose,
  rail,
}: {
  minutes: number;
  onChoose: (next: number) => void;
  /** True in the narrow desktop rail, where the unit only fits at the tighter gap. */
  rail: boolean;
}): React.JSX.Element {
  const gap = rail ? PRESET_GAP_RAIL : PRESET_GAP;
  // Two touch-target chips and the gap between them: the narrowest a pair may be.
  const pairBasis = 2 * touchTarget.minimum + gap;
  return (
    <View
      style={[styles.row, styles.presetRow, { gap }]}
      accessibilityRole="radiogroup"
      accessibilityLabel={WRITING_TIMER_PRESET_GROUP_LABEL}
      testID="writing-timer-row-presets"
    >
      <View style={[styles.presetGrid, { gap }]} testID="writing-timer-preset-grid">
        {PRESET_PAIRS.map((pair) => (
          <View
            key={pair.join('-')}
            style={[styles.presetPair, { gap, flexBasis: pairBasis, minWidth: pairBasis }]}
          >
            {pair.map((option) => (
              <PresetChip
                key={option}
                option={option}
                selected={option === minutes}
                onChoose={onChoose}
              />
            ))}
          </View>
        ))}
      </View>
      <PresetUnit />
    </View>
  );
}

/** One control in the pill, at the 44dp touch floor. */
function TimerControl({
  label,
  a11yLabel,
  onPress,
  testID,
  icon,
  iconOnly = false,
  docked = false,
}: {
  label: string;
  a11yLabel: string;
  onPress: () => void;
  testID: string;
  icon?: React.ReactNode;
  iconOnly?: boolean;
  docked?: boolean;
}): React.JSX.Element {
  return (
    <TouchableOpacity
      style={[styles.control, docked ? styles.controlDocked : null]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={a11yLabel}
      accessibilityState={{ disabled: false }}
      testID={testID}
    >
      {icon}
      {iconOnly ? null : <Text style={styles.controlLabel}>{label}</Text>}
    </TouchableOpacity>
  );
}

/**
 * Whichever of start / pause / resume / stop the current state offers.
 *
 * A fragment, not a row of its own: the controls sit beside the readout on the
 * pill's first row, while the preset choices can reflow independently below.
 */
function LiveTimerControls({
  view,
  controls,
  compact,
  docked,
}: {
  view: TimerView;
  controls: RitualControls;
  compact: boolean;
  docked: boolean;
}): React.JSX.Element {
  return (
    <>
      {view.showPause ? (
        <TimerControl
          label={WRITING_TIMER_PAUSE}
          a11yLabel={WRITING_TIMER_PAUSE_A11Y}
          onPress={controls.pause}
          testID="writing-timer-pause"
          icon={<Pause color={colors.paper.inkSoft} size={20} {...decorativeHidden()} />}
          iconOnly={compact}
          docked={docked}
        />
      ) : null}
      {view.showResume ? (
        <TimerControl
          label={WRITING_TIMER_RESUME}
          a11yLabel={WRITING_TIMER_RESUME_A11Y}
          onPress={controls.resume}
          testID="writing-timer-resume"
          icon={<Play color={colors.paper.inkSoft} size={20} {...decorativeHidden()} />}
          iconOnly={compact}
          docked={docked}
        />
      ) : null}
      {view.showStop ? (
        <TimerControl
          label={WRITING_TIMER_STOP}
          a11yLabel={WRITING_TIMER_STOP_A11Y}
          onPress={controls.complete}
          testID="writing-timer-stop"
          icon={<Square color={colors.paper.inkSoft} size={18} {...decorativeHidden()} />}
          iconOnly={compact}
          docked={docked}
        />
      ) : null}
    </>
  );
}

/** The mutually exclusive idle and live controls. */
function TimerControls({
  view,
  controls,
  onStart,
  onMinimize,
  compact,
  docked,
}: {
  view: TimerView;
  controls: RitualControls;
  onStart: () => void;
  onMinimize: () => void;
  compact: boolean;
  docked: boolean;
}): React.JSX.Element {
  if (view.showStart) {
    return (
      <>
        <TimerControl
          label={WRITING_TIMER_START}
          a11yLabel={WRITING_TIMER_START_A11Y}
          onPress={onStart}
          testID="writing-timer-start"
          icon={<Play color={colors.paper.inkSoft} size={20} {...decorativeHidden()} />}
          iconOnly
          docked={docked}
        />
        <TimerControl
          label={WRITING_TIMER_MINIMIZE}
          a11yLabel={WRITING_TIMER_MINIMIZE_A11Y}
          onPress={onMinimize}
          testID="writing-timer-minimize"
          icon={<Minus color={colors.paper.inkSoft} size={20} {...decorativeHidden()} />}
          iconOnly
          docked={docked}
        />
      </>
    );
  }
  return <LiveTimerControls view={view} controls={controls} compact={compact} docked={docked} />;
}

interface SessionReport {
  status: EngineStatus;
  elapsedMs: number;
  minutes: number;
  controls: RitualControls;
  onComplete: (result: WritingSessionResult) => void;
}

/**
 * Report a finished session exactly once, on the edge into ``complete``.
 *
 * The engine lands both a countdown that reached zero and a session the writer
 * stopped on the same status, so the edge — not the status — is the event. The
 * timer then cancels itself back to rest, which is what lets a second session
 * begin in the same mount without carrying anything over from the first.
 */
function useSessionReport({
  status,
  elapsedMs,
  minutes,
  controls,
  onComplete,
}: SessionReport): void {
  const onCompleteRef = useRef(onComplete);
  onCompleteRef.current = onComplete;
  const prevStatusRef = useRef(status);
  useEffect(() => {
    const previous = prevStatusRef.current;
    prevStatusRef.current = status;
    if (previous === 'complete' || status !== 'complete') return;
    onCompleteRef.current(toWritingSessionResult({ plannedMinutes: minutes, elapsedMs }));
    controls.cancel();
  }, [status, elapsedMs, minutes, controls]);
}

/**
 * The pill's collapsed state, and the two moves that change it.
 *
 * Extracted so the component below reads as a description of what it renders.
 * ``expand`` is deliberately conditional: the pill only re-opens while the
 * timer is at rest, because the presets it re-opens onto cannot be changed
 * mid-session anyway.
 */
function useCompactPill(status: EngineStatus): {
  compact: boolean;
  collapse: () => void;
  expand: () => void;
} {
  const [compact, setCompact] = useState(false);
  const collapse = useCallback(() => setCompact(true), []);
  const expand = useCallback(() => {
    if (status === 'idle') setCompact(false);
  }, [status]);
  return { compact, collapse, expand };
}

/**
 * Turn a resting minimized pill into a stowed timer where stowing applies.
 *
 * One rule covers both ways a resting timer becomes compact — the Minimize
 * control, and a session ending — so neither leaves a pill in the column. The
 * pill is un-compacted as it is stowed, so the header icon reopens the full
 * setter. A layout effect, so the interim pill is never painted. Where the
 * stow no longer applies (the window widened onto the desk-side rail) the
 * parent's flag is cleared, so its icon never points at a visible timer.
 * Returns whether the timer is currently put away.
 */
function useStowRestingPill(
  stow: WritingTimerStow | undefined,
  noRail: boolean,
  idle: boolean,
  compact: boolean,
  expand: () => void,
): boolean {
  const onStowedChange = stow?.onStowedChange;
  const stowed = stow?.stowed ?? false;
  const stowable = onStowedChange != null && noRail;
  const restingCompact = idle && compact;
  useLayoutEffect(() => {
    if (onStowedChange == null) return;
    if (!stowable) {
      if (stowed) onStowedChange(false);
      return;
    }
    if (!restingCompact) return;
    expand();
    onStowedChange(true);
  }, [expand, onStowedChange, restingCompact, stowable, stowed]);
  // Hidden while put away; true is the caller's cue to render nothing.
  return stowable && idle && stowed;
}

/**
 * Start the session once, on mount, when the page was opened to run one.
 *
 * Latched on a ref rather than on the engine's status: the status leaves
 * ``idle`` the moment the session starts and returns to it after the session is
 * reported and cancelled, so a status-based guard would start a second session
 * the instant the first one ended.
 */
function useAutoStart(autoStart: boolean, begin: () => void): void {
  const beginRef = useRef(begin);
  beginRef.current = begin;
  const startedRef = useRef(false);
  useEffect(() => {
    if (!autoStart || startedRef.current) return;
    startedRef.current = true;
    beginRef.current();
  }, [autoStart]);
}

/**
 * The engine config for a writing session of the given length.
 *
 * Every bell is explicitly off. ``cuesForMeditation`` defaults ``start_bell``
 * and ``end_bell`` to true, so a bare meditation config would schedule a gong
 * at 0:00 and again at the end — silent today only because the engine
 * substitutes no-op adapters when a caller passes none. Relying on that would
 * put a meditation gong one prop away from the writing page.
 */
function useWritingConfig(minutes: number): MeditationTimerConfig {
  return useMemo(
    () => ({
      mode: 'meditation_timer',
      duration_minutes: minutes,
      start_bell: false,
      halfway_bell: false,
      end_bell: false,
    }),
    [minutes],
  );
}

/**
 * The grip that drags a running timer aside (#3132).
 *
 * The handle is the drag surface, not the pill, so Pause and Stop keep their
 * single-tap meaning. A tap on it does nothing: a running pill is already
 * collapsed, and has no setter to open until the session ends. The arrow keys
 * move the pill too, for a writer who cannot drag.
 */
function TimerDragHandle({ handlers }: { handlers: TimerDrag['handlers'] }): React.JSX.Element {
  return (
    <View
      {...handlers}
      style={[styles.dragHandle, DRAG_HANDLE_WEB_STYLE]}
      tabIndex={0}
      accessibilityRole="button"
      accessibilityLabel={WRITING_TIMER_MOVE_A11Y}
      aria-keyshortcuts="ArrowUp ArrowDown ArrowLeft ArrowRight"
      testID="writing-timer-drag-handle"
    >
      <GripVertical color={colors.paper.inkSoft} size={20} {...decorativeHidden()} />
    </View>
  );
}

interface TimerPillProps {
  expandedRail: boolean;
  compact: boolean;
  docked: boolean;
  idle: boolean;
  minutes: number;
  view: TimerView;
  controls: RitualControls;
  onStart: () => void;
  onMinimize: () => void;
  onChooseMinutes: (_minutes: number) => void;
  drag: TimerDrag;
}

function TimerReadout({
  view,
  docked,
  idle,
}: {
  view: TimerView;
  docked: boolean;
  idle: boolean;
}): React.JSX.Element {
  return (
    <Text
      style={[
        styles.readout,
        docked ? styles.readoutDocked : null,
        docked && idle && styles.intrinsicReadout,
      ]}
      numberOfLines={docked && !idle ? undefined : 1}
      accessibilityRole="text"
      accessibilityLabel={`${WRITING_TIMER_A11Y_LABEL}: ${view.readoutA11yLabel}`}
      testID="writing-timer-readout"
    >
      {view.readout}
    </Text>
  );
}

/** Live controls keep their rail; the resting clock can fit its text. */
function dockedPillStyles(docked: boolean, idle: boolean) {
  if (!docked) return undefined;
  return [styles.pillDocked, idle && styles.intrinsicReadout];
}

/** The pill's shape for the mount it is drawn in. */
function pillStyles({
  compact,
  expandedRail,
  docked,
  idle,
}: Pick<TimerPillProps, 'compact' | 'expandedRail' | 'docked' | 'idle'>) {
  return [
    styles.pill,
    compact ? styles.pillCompact : styles.pillExpanded,
    !compact && expandedRail && styles.pillExpandedRail,
    dockedPillStyles(docked, idle),
  ];
}

/** Where the writer has dragged the pill to, as an offset from its rail. */
function draggedStyle(drag: TimerDrag) {
  return drag.enabled ? { transform: drag.offset.getTranslateTransform() } : null;
}

/** The paper pill itself, shared by its expanded and desk-side mounts. */
function TimerPill({
  expandedRail,
  compact,
  docked,
  idle,
  minutes,
  view,
  controls,
  onStart,
  onMinimize,
  onChooseMinutes,
  drag,
}: TimerPillProps): React.JSX.Element {
  return (
    <Animated.View
      ref={drag.pillRef}
      style={[pillStyles({ compact, expandedRail, docked, idle }), draggedStyle(drag)]}
      pointerEvents="auto"
      testID="writing-timer-pill"
    >
      <View
        style={[styles.row, docked ? styles.rowDocked : null]}
        testID="writing-timer-row-readout"
      >
        {drag.enabled ? <TimerDragHandle handlers={drag.handlers} /> : null}
        <TimerReadout view={view} docked={docked} idle={idle} />
        {compact && idle ? null : (
          <TimerControls
            view={view}
            controls={controls}
            onStart={onStart}
            onMinimize={onMinimize}
            compact={compact}
            docked={docked}
          />
        )}
      </View>
      {!compact && view.showPresets ? (
        <PresetRow minutes={minutes} onChoose={onChooseMinutes} rail={expandedRail} />
      ) : null}
    </Animated.View>
  );
}

function TimerTrack({
  compact,
  docked,
  expandedRail,
  withinBand,
  children,
}: {
  compact: boolean;
  docked: boolean;
  expandedRail: boolean;
  withinBand: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  if (docked) {
    return (
      <View style={styles.dockTrack} pointerEvents="box-none" testID="writing-timer-dock-track">
        {children}
      </View>
    );
  }
  if (compact) return <>{children}</>;
  return (
    <View
      style={[
        styles.expandedTrack,
        expandedRail && styles.expandedRail,
        withinBand && styles.trackWithinBand,
      ]}
      pointerEvents="box-none"
      testID="writing-timer-expanded-track"
    >
      {children}
    </View>
  );
}

/** Mount the pill full-width at rest or as a trailing-edge compact control. */
function TimerMount({
  compact,
  docked,
  expandedRail,
  idle,
  onExpand,
  withinBand,
  children,
}: {
  compact: boolean;
  docked: boolean;
  expandedRail: boolean;
  idle: boolean;
  onExpand: () => void;
  withinBand: boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  const mountedPill =
    compact && idle ? (
      <TouchableOpacity
        onPress={onExpand}
        accessibilityRole="button"
        accessibilityLabel="Open writing timer options"
        testID="writing-timer-compact"
      >
        {children}
      </TouchableOpacity>
    ) : (
      <View testID={compact ? 'writing-timer-compact' : undefined}>{children}</View>
    );
  return (
    <View
      style={[
        styles.floatingWrapper,
        withinBand && styles.bandWrapper,
        compact ? styles.floatingWrapperCompact : null,
        docked ? styles.floatingWrapperDocked : null,
        idle ? null : styles.floatingWrapperRunning,
      ]}
      pointerEvents="box-none"
      testID="writing-timer-wrapper"
    >
      <TimerTrack {...{ compact, docked, expandedRail, withinBand }}>{mountedPill}</TimerTrack>
    </View>
  );
}

function useTimerActions(
  status: EngineStatus,
  controls: RitualControls,
  collapse: () => void,
  setMinutes: React.Dispatch<React.SetStateAction<number>>,
  onStart?: () => void,
): { chooseMinutes: (_next: number) => void; start: () => void } {
  const statusRef = useRef(status);
  statusRef.current = status;
  const chooseMinutes = useCallback(
    (next: number) => {
      setMinutes((current) => nextDurationMinutes(statusRef.current, current, next));
    },
    [setMinutes],
  );
  const start = useCallback(() => {
    onStart?.();
    collapse();
    controls.start();
  }, [collapse, controls, onStart]);
  return { chooseMinutes, start };
}

function useTimerMountLayout(compact: boolean): { desktopRail: boolean; docked: boolean } {
  const desktopRail = useWindowDimensions().width >= TIMER_DOCK_MIN_VIEWPORT_WIDTH;
  return { desktopRail, docked: compact && desktopRail };
}

/** One session's engine, what it reads as, and its single report when it ends. */
function useWritingSession(
  minutes: number,
  deps: EngineDeps,
  onComplete: WritingTimerProps['onComplete'],
) {
  const [state, controls] = useRitualEngine(useWritingConfig(minutes), deps);
  const { status, elapsedMs, remainingMs } = state;
  useSessionReport({ status, elapsedMs, minutes, controls, onComplete });
  return { state, controls, view: describeTimer({ status, remainingMs, minutes }) };
}

function WritingTimer({
  initialMinutes = DEFAULT_WRITING_MINUTES,
  autoStart = false,
  onComplete,
  onStart,
  withinBand = false,
  stow,
  dragBounds,
  deps = NO_DEPS,
}: WritingTimerProps): React.JSX.Element | null {
  const [minutes, setMinutes] = useState(initialMinutes);
  const { state, controls, view } = useWritingSession(minutes, deps, onComplete);
  const { compact, collapse, expand } = useCompactPill(state.status);
  const { desktopRail, docked } = useTimerMountLayout(compact);
  const actions = useTimerActions(state.status, controls, collapse, setMinutes, onStart);
  useAutoStart(autoStart, actions.start);
  const idle = state.status === 'idle';
  const drag = useTimerDrag(!idle, dragBounds);
  const putAway = useStowRestingPill(stow, !desktopRail, idle, compact, expand);
  if (putAway) return null;
  return (
    <TimerMount
      compact={compact}
      docked={docked}
      expandedRail={desktopRail}
      idle={idle}
      onExpand={expand}
      withinBand={withinBand}
    >
      <TimerPill
        expandedRail={desktopRail}
        compact={compact}
        docked={docked}
        idle={idle}
        minutes={minutes}
        view={view}
        controls={controls}
        onStart={actions.start}
        onMinimize={collapse}
        onChooseMinutes={actions.chooseMinutes}
        drag={drag}
      />
    </TimerMount>
  );
}

const styles = StyleSheet.create({
  /**
   * Lifted a resonance band's height above the page edge, the offset the page's
   * bottom inset is sized around (resonance itself now sits in the margin's flow,
   * #3004). ``box-none`` keeps this band from becoming the thing that swallows
   * a tap meant for something below it.
   */
  floatingWrapper: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: RESONANCE_BUTTON_CLEARANCE,
  },
  bandWrapper: {
    position: 'relative',
    bottom: 0,
  },
  floatingWrapperCompact: {
    left: undefined,
    alignItems: 'flex-end',
    paddingRight: journalSheet.deskPaddingH,
  },
  floatingWrapperDocked: {
    left: 0,
    alignItems: 'stretch',
    paddingRight: 0,
  },
  floatingWrapperRunning: {
    zIndex: RUNNING_TIMER_LAYER,
  },
  dockTrack: {
    width: '100%',
    maxWidth: TIMER_DOCK_TRACK_MAX_WIDTH,
    alignSelf: 'center',
    alignItems: 'flex-end',
  },
  expandedTrack: {
    width: '100%',
    alignItems: 'center',
    paddingHorizontal: journalSheet.deskPaddingH,
  },
  /** Expanded options stay on the paper's trailing edge, clear of the body. */
  expandedRail: {
    maxWidth: JOURNAL_SHEET_MAX_WIDTH,
    alignSelf: 'center',
    alignItems: 'flex-end',
    paddingHorizontal: 0,
  },
  /** The band's scroll content already supplies the inset and shadow clearance. */
  trackWithinBand: {
    paddingHorizontal: 0,
  },
  /**
   * Keep the readout and controls together above independently wrapping
   * presets. The surface measures this column, so larger text can grow the
   * reserved band without overlapping page controls.
   */
  pill: {
    flexDirection: 'column',
    gap: WRITING_TIMER_ROW_GAP,
    paddingVertical: WRITING_TIMER_PILL_PADDING_V,
    paddingHorizontal: SPACING.md,
    borderRadius: BORDER_RADIUS.xl,
    ...floatingChrome.pill,
  },
  pillExpanded: {
    width: '100%',
    maxWidth: journalLayout.pageMaxWidth - 2 * SPACING.md,
  },
  pillExpandedRail: {
    // Fit the margin and its page inset without entering the writing column.
    width: journalLayout.marginColumnWidth + journalLayout.pageHorizontalPadding,
    paddingHorizontal: SPACING.sm,
  },
  pillCompact: {
    minWidth: 180,
  },
  pillDocked: {
    width: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    paddingHorizontal: 0,
    paddingVertical: 0,
    gap: 0,
    borderRadius: BORDER_RADIUS.md,
  },
  /** One row of the pill. Fixed height, so the pill's own height is countable. */
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm,
    height: WRITING_TIMER_ROW_HEIGHT,
  },
  // Larger system text may need another line; measured band clearance grows
  // with it instead of clipping the unit or shrinking the touch targets. The
  // grid wraps inside; the row holds it and the unit, level with its last row.
  presetRow: {
    height: 'auto',
    minHeight: WRITING_TIMER_ROW_HEIGHT,
    alignItems: 'flex-end',
  },
  /** The pairs' wrapping line; it takes the row's width beside the unit. */
  presetGrid: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
  },
  /** Two chips that split the pair's width equally; pairs grow equally from one basis. */
  presetPair: {
    flexGrow: 1,
    flexDirection: 'row',
  },
  /**
   * The unit's own slot, at the trailing edge, centred on the last row's 44dp
   * height.
   */
  presetUnitSlot: {
    minHeight: touchTarget.minimum,
    justifyContent: 'center',
    alignItems: 'flex-end',
  },
  rowDocked: {
    flexDirection: 'column',
    gap: 0,
    height: 'auto',
  },
  readout: {
    ...editorialType.action,
    color: colors.paper.ink,
    // Takes the slack on its row, so the controls sit at the trailing edge and
    // a changing readout never shifts them.
    flex: 1,
  },
  readoutDocked: {
    fontSize: editorialType.action.fontSize,
    fontWeight: '400',
    fontVariant: ['tabular-nums'],
    letterSpacing: -0.5,
    width: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    minHeight: touchTarget.minimum,
    flex: undefined,
    textAlign: 'center',
    textAlignVertical: 'center',
    lineHeight: touchTarget.minimum,
  },
  // At rest this sits below the finished note; it can use its natural width.
  // Live controls retain their narrow rail beside the writing field.
  intrinsicReadout: {
    width: 'auto',
    minWidth: touchTarget.minimum,
  },
  /**
   * Presets share their row's width instead of demanding their own. ``flex: 1``
   * is what lets four of them compress onto a narrow phone rather than pushing
   * the row wider than the screen; the touch-target minimum is the floor they
   * compress to.
   */
  preset: {
    flex: 1,
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    justifyContent: 'center',
    alignItems: 'center',
    paddingHorizontal: SPACING.xs,
    borderRadius: BORDER_RADIUS.md,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.paper.hairline,
  },
  presetSelected: {
    backgroundColor: colors.paper.anchorHighlight,
    borderColor: colors.paper.inkSoft,
  },
  /**
   * A preset is pressed, so its label is interactive text and takes the
   * interactive face rather than the 13px caption face, which sits below the
   * tappable floor and is for metadata the reader only ever looks at.
   */
  presetLabel: {
    ...editorialType.action,
    color: colors.paper.inkSoft,
  },
  /**
   * The unit, said once after the four numbers. Read-only metadata beside the
   * radios (each of which carries "Write for N minutes" as its name), so the
   * caption face is the right one here; it is hidden from the a11y tree.
   */
  presetUnit: {
    ...editorialType.caption,
    color: colors.paper.inkSoft,
  },
  control: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    justifyContent: 'center',
    paddingHorizontal: SPACING.sm,
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.xs,
  },
  /** One touch target, on the readout's row or, in the desk-side rail, above it. */
  dragHandle: {
    width: touchTarget.minimum,
    height: touchTarget.minimum,
    alignItems: 'center',
    justifyContent: 'center',
  },
  controlDocked: {
    width: touchTarget.minimum,
    paddingHorizontal: 0,
  },
  controlLabel: {
    ...editorialType.action,
    color: colors.paper.inkSoft,
  },
});

export default WritingTimer;
