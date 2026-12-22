/**
 * ``WritingSessionSurface`` — the quiet mount point for timed writing.
 *
 * Holds the one piece of state a finished session leaves behind and decides
 * what, if anything, to say about it. Kept apart from {@link WritingTimer}
 * deliberately: the timer repaints ten times a second while a session runs, and
 * this does not repaint at all until a session ends. Anything a later lane
 * hangs off a finished session — an offer to keep it as a habit, or as a
 * practice — belongs here or in the banner's ``children``, not in the ticking
 * leaf.
 *
 * A full session gets a note back; an early stop gets one only after its
 * measured habit log confirms. Stopping early is
 * the writer saying they are done, and remarking on that would be the page
 * commenting on a decision it was not asked about — the elapsed time is still
 * reported to whatever consumes the session either way. That is a decision
 * about what to SAY, not about what a session is worth: a later lane that wants
 * early-stopped sessions reads them off the timer directly rather than
 * loosening this guard.
 *
 * So a standing note is replaced only by a newer note, and otherwise goes away
 * only when the writer closes it. A session with nothing to report leaves the
 * note alone rather than clearing it — having nothing to say is not grounds to
 * destroy a report that already exists, and a note that offers only dismissal
 * must not dismiss itself. It is also the rule the rest of the surface already
 * kept: starting a second session, pausing it, resuming it and changing its
 * length all leave a standing note untouched, and the early stop was the single
 * deviation.
 *
 * The cost of that choice, accepted knowingly: after a finished session and
 * then an abandoned one, the note describes a session two sessions back. It
 * stays true, it stays one tap from gone, and a stale sentence is a smaller
 * harm than an offer that disappears under the writer's thumb.
 *
 * What this buys the banner's ``children`` slot is written out in
 * {@link WritingSessionBanner}.
 */
import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Platform,
  ScrollView,
  StyleSheet,
  View,
  useWindowDimensions,
  type LayoutChangeEvent,
  type ViewStyle,
} from 'react-native';

import {
  RESONANCE_BUTTON_CLEARANCE,
  WRITING_BAND_LOWERED_CLEARANCE,
  WRITING_TIMER_CLEARANCE,
} from './JournalEntry.styles';
import { webBoxOf, webContainerBoxOf, type Box } from './webBox';
import type { LoggedWritingSession, WritingSessionResult } from './writingSession';
import WritingSessionBanner from './WritingSessionBanner';
import WritingTimer, { type WritingTimerStow } from './WritingTimer';

import { decorativeHidden } from '@/components/a11yHidden';
import { SPACING, journalSheet, touchTarget } from '@/design/tokens';
import type { EngineDeps } from '@/features/Practice/engine/types';

/** Room for the downward shadow at the phone viewport's bottom edge. */
const IDLE_DOCK_BOTTOM_INSET = journalSheet.deskPaddingH + SPACING.md;
/**
 * Paper left between the bottom of the writing sheet and the idle tray, so the
 * two read as separate objects rather than one card butted against the next.
 * Cosmetic, so it is kept only while tray and gap together take at most a
 * third of the window. Past that the writing is already short of room (a
 * short window, or 200% zoom on a phone), and the gap would come out of it.
 */
export const IDLE_DOCK_TOP_GAP = SPACING.lg;
/** The tray keeps its gap while tray plus gap fit in 1/N of the window's height. */
const IDLE_DOCK_GAP_WINDOW_SHARE = 3;

export interface WritingSessionSurfaceProps {
  /** A confirmed log may also give an early-stopped session a factual note. */
  loggedSession?: LoggedWritingSession;
  /** The length the timer opens at; the writer can change it before starting. */
  initialMinutes?: number;
  /**
   * Begin the session on mount, because the page was opened in order to run it.
   *
   * Passed straight through to {@link WritingTimer}, whose prop carries the
   * reason it exists and the reason it is never a default.
   */
  autoStart?: boolean;
  /**
   * Every finished session, INCLUDING one the writer stopped early.
   *
   * Distinct from the note above, which speaks only for a session that ran its
   * whole length. That guard is about what the page SAYS; a session stopped at
   * twelve minutes of twenty is still twelve minutes of writing, and a consumer
   * recording it against a practice needs to hear about it. Reported before the
   * note is decided, so the two can never disagree about whether a session
   * happened.
   */
  onSession?: (_result: WritingSessionResult) => void;
  /**
   * What to hang in the note's ``children`` slot for a session that finished.
   *
   * A render prop rather than an import, so this module keeps the scope floor
   * ``writingTimerScope`` holds it to: an offer that saves a habit or a
   * practice reaches a store and the server, and it is the hosting screen that
   * supplies it. Absent, the note is exactly what it was — a sentence and a
   * way to close it.
   */
  renderOffer?: (_result: WritingSessionResult) => React.ReactNode;
  /** Reserve the measured note and timer together in the page scroller. */
  onClearanceChange?: (_clearance: number) => void;
  /** Reserve an untouched phone timer outside the paper instead of inside its scroller. */
  onIdleDockHeightChange?: (_height: number) => void;
  /** Where a minimized resting timer is put away; see {@link WritingTimerStow}. */
  stow?: WritingTimerStow;
  /** The engine's clock and adapter seam; tests inject it, production does not. */
  deps?: EngineDeps;
}

/**
 * A finished session, plus a number that changes for every session reported.
 *
 * The number is what keys the offer. Two sessions of the same length produce
 * equal results, and the banner is REPLACED rather than remounted, so without
 * it an offer halfway through an interaction would carry its state across onto
 * a sentence about a different session — which is precisely what
 * ``WritingSessionBanner``'s docstring tells the slot's occupant not to allow.
 */
interface StandingNote {
  message?: string;
  result: WritingSessionResult;
  ordinal: number;
}

/**
 * What the page must reserve for the band: scroller clearance for a floating
 * band, or height below the paper for an idle phone tray. ``undefined`` leaves
 * a value as it was, which is how an unmeasured band holds still.
 */
function bandReservation({
  empty,
  idleDocked,
  gapLimit,
  lift,
  scrollWholeSurface,
  visibleHeight,
}: BandPlacement & {
  lift: number;
  scrollWholeSurface: boolean;
  visibleHeight: number | null;
}): { clearance?: number; dockHeight?: number } {
  // A stowed timer with no note shows nothing, so the page keeps all its room.
  if (empty) return { clearance: 0, dockHeight: 0 };
  if (idleDocked) {
    if (visibleHeight === null) return { clearance: 0 };
    const tray = visibleHeight + IDLE_DOCK_BOTTOM_INSET;
    const gapped = tray + IDLE_DOCK_TOP_GAP;
    return { clearance: 0, dockHeight: gapped <= gapLimit ? gapped : tray };
  }
  if (visibleHeight === null) return { dockHeight: 0 };
  const floor = scrollWholeSurface ? 0 : WRITING_TIMER_CLEARANCE;
  return { clearance: Math.max(floor, visibleHeight + lift + SPACING.md), dockHeight: 0 };
}

/** Where the band sits now, and the most an idle tray may take with its gap. */
interface BandPlacement {
  empty: boolean;
  idleDocked: boolean;
  gapLimit: number;
}

function useBandClearance(
  onClearanceChange: WritingSessionSurfaceProps['onClearanceChange'],
  onIdleDockHeightChange: WritingSessionSurfaceProps['onIdleDockHeightChange'],
  scrollWholeSurface: boolean,
  lift: number,
  { empty, idleDocked, gapLimit }: BandPlacement,
) {
  const [visibleHeight, setVisibleHeight] = useState<number | null>(null);
  const reportLayout = useCallback((event: LayoutChangeEvent) => {
    setVisibleHeight(event.nativeEvent.layout.height);
  }, []);
  // A layout effect, not a passive one: the page makes room for the band in
  // the same commit that measured it, so no frame is painted between the two
  // with the band over writing that has not yet moved out of its way (#3481).
  useLayoutEffect(() => {
    const { clearance, dockHeight } = bandReservation({
      empty,
      idleDocked,
      gapLimit,
      lift,
      scrollWholeSurface,
      visibleHeight,
    });
    if (clearance !== undefined) onClearanceChange?.(clearance);
    if (dockHeight !== undefined) onIdleDockHeightChange?.(dockHeight);
  }, [
    empty,
    gapLimit,
    idleDocked,
    lift,
    onClearanceChange,
    onIdleDockHeightChange,
    scrollWholeSurface,
    visibleHeight,
  ]);
  useEffect(
    () => () => {
      onIdleDockHeightChange?.(0);
    },
    [onIdleDockHeightChange],
  );
  return { reportLayout, measured: visibleHeight !== null, visibleHeight };
}

function useStandingNote(
  onSession: WritingSessionSurfaceProps['onSession'],
  loggedSession: WritingSessionSurfaceProps['loggedSession'],
) {
  const [note, setNote] = useState<StandingNote | null>(null);
  const latest = useRef<WritingSessionResult | null>(null);
  const dismissed = useRef<WritingSessionResult | null>(null);
  const dismiss = useCallback(() => {
    dismissed.current = latest.current;
    setNote(null);
  }, []);
  // Keep the timer callback stable while delivering the latest session listener.
  const onSessionRef = useRef(onSession);
  onSessionRef.current = onSession;
  const record = useCallback((result: WritingSessionResult) => {
    latest.current = result;
    dismissed.current = null;
    onSessionRef.current?.(result);
    if (!result.reachedFullDuration) return;
    setNote((previous) => ({ result, ordinal: (previous?.ordinal ?? 0) + 1 }));
  }, []);
  useEffect(() => {
    if (
      !loggedSession ||
      loggedSession.result !== latest.current ||
      loggedSession.result === dismissed.current
    )
      return;
    setNote((previous) => ({
      result: loggedSession.result,
      message: loggedSession.message,
      ordinal:
        previous?.result === loggedSession.result ? previous.ordinal : (previous?.ordinal ?? 0) + 1,
    }));
  }, [loggedSession]);
  return { note, dismiss, record };
}

/** The height a lowered band gains by giving up its resonance-sized lift. */
const LIFT_GIVEN_UP = RESONANCE_BUTTON_CLEARANCE - WRITING_BAND_LOWERED_CLEARANCE;
/** Match the page's single-column breakpoint: below it, there is no side rail for an idle card. */
export const IDLE_TIMER_DOCK_MAX_WIDTH = 600;

function useIdleTimerDock(): {
  idleDocked: boolean;
  idleDockMaxHeight: number;
  gapLimit: number;
  beginFloatingSession: () => void;
} {
  const [hasStarted, setHasStarted] = useState(false);
  const window = useWindowDimensions();
  const idleDocked = window.width < IDLE_TIMER_DOCK_MAX_WIDTH && !hasStarted;
  const beginFloatingSession = useCallback(() => setHasStarted(true), []);
  // RN Web applies maxHeight to the content box; leave the tray's outer inset
  // outside that cap so padding can never push its top above the viewport.
  const idleDockMaxHeight = Math.max(0, window.height - touchTarget.minimum - SPACING.lg);
  const gapLimit = window.height / IDLE_DOCK_GAP_WINDOW_SHARE;
  return { idleDocked, idleDockMaxHeight, gapLimit, beginFloatingSession };
}

function useBandBounds() {
  // The band's height as it would be at the full lift, whichever lift it was
  // measured at, so lowering it can never feed back into the decision to lower.
  const [liftedHeight, setLiftedHeight] = useState(Infinity);
  const [contentHeight, setContentHeight] = useState(0);
  // Measure the unshrunk note, offers and clock: enlarged text and an open
  // picker need their real height, rather than a count of nominal targets.
  const lowered = contentHeight > liftedHeight;
  const loweredRef = useRef(lowered);
  loweredRef.current = lowered;
  const scrollWholeSurface = contentHeight > liftedHeight + (lowered ? LIFT_GIVEN_UP : 0);
  const reportBandLayout = useCallback((event: LayoutChangeEvent) => {
    const measured = event.nativeEvent.layout.height;
    setLiftedHeight(loweredRef.current ? measured - LIFT_GIVEN_UP : measured);
  }, []);
  const reportContentSize = useCallback((_width: number, height: number) => {
    setContentHeight(height);
  }, []);
  const lift = lowered ? WRITING_BAND_LOWERED_CLEARANCE : RESONANCE_BUTTON_CLEARANCE;
  return { scrollWholeSurface, lift, reportBandLayout, reportContentSize, contentHeight };
}

function StandingSessionNote({
  note,
  dismiss,
  scrollWholeSurface,
  renderOffer,
}: {
  note: StandingNote | null;
  dismiss: () => void;
  scrollWholeSurface: boolean;
  renderOffer: WritingSessionSurfaceProps['renderOffer'];
}): React.JSX.Element | null {
  if (note === null) return null;
  return (
    <WritingSessionBanner
      result={note.result}
      onDismiss={dismiss}
      scrollWholeSurface={scrollWholeSurface}
      loggedMessage={note.message}
    >
      {renderOffer === undefined || !note.result.reachedFullDuration ? null : (
        <React.Fragment key={note.ordinal}>{renderOffer(note.result)}</React.Fragment>
      )}
    </WritingSessionBanner>
  );
}

function writingBandStyle(layout: {
  idleDocked: boolean;
  idleDockMaxHeight: number;
  lift: number;
  unreserved: boolean;
  scrollWholeSurface: boolean;
}) {
  return [
    styles.band,
    layout.idleDocked ? styles.idleDock : null,
    !layout.scrollWholeSurface && styles.unclipped,
    {
      bottom: layout.idleDocked ? 0 : layout.lift,
      maxHeight: layout.idleDocked ? layout.idleDockMaxHeight : undefined,
      opacity: layout.unreserved ? 0 : 1,
    },
  ];
}

function writingScrollStyles(layout: ReturnType<typeof useWritingBandLayout>) {
  // In an extremely short window the viewport cannot fit a target plus its
  // shadow gutters. Keep the controls reachable before preserving that space.
  const roomForShadow =
    (layout.visibleHeight ?? Infinity) >= touchTarget.minimum + SPACING.md + IDLE_DOCK_BOTTOM_INSET;
  return {
    style: [
      styles.content,
      !layout.scrollWholeSurface && styles.unclipped,
      layout.idleDocked ? styles.idleDockContent : null,
      layout.idleDocked ? { maxHeight: layout.idleDockMaxHeight } : null,
    ],
    contentContainerStyle: [
      styles.passThrough,
      styles.shadowClearance,
      (!layout.scrollWholeSurface || !roomForShadow) && styles.unclippedContent,
    ],
  };
}

function useWritingBandLayout(
  onClearanceChange: WritingSessionSurfaceProps['onClearanceChange'],
  onIdleDockHeightChange: WritingSessionSurfaceProps['onIdleDockHeightChange'],
  { empty }: { empty: boolean },
) {
  const { idleDocked, idleDockMaxHeight, gapLimit, beginFloatingSession } = useIdleTimerDock();
  const bounds = useBandBounds();
  // A dock has no lift to give up: compare its natural height directly with
  // its capped viewport instead of using the floating band's lift arithmetic.
  const scrollWholeSurface = idleDocked
    ? bounds.contentHeight > idleDockMaxHeight
    : bounds.scrollWholeSurface;
  const { reportLayout, measured, visibleHeight } = useBandClearance(
    onClearanceChange,
    onIdleDockHeightChange,
    scrollWholeSurface,
    bounds.lift,
    { empty, idleDocked, gapLimit },
  );
  // An untouched dock has room on the page only once it has been measured, so
  // until then it lays out unpainted and untouchable instead of over the writing.
  const unreserved = idleDocked && !measured;
  return {
    ...bounds,
    scrollWholeSurface,
    idleDocked,
    idleDockMaxHeight,
    beginFloatingSession,
    reportLayout,
    visibleHeight,
    unreserved,
  };
}

/**
 * Where a running timer may be dragged. The band is laid out against the
 * screen, so that is the area. A band that scrolls clips anything outside
 * itself, so there the pill stays within the band.
 */
function useTimerDragBounds(scrollWholeSurface: boolean): {
  bandRef: React.RefObject<View | null>;
  dragBounds: () => Box | null;
} {
  const bandRef = useRef<View>(null);
  const dragBounds = useCallback(
    () => (scrollWholeSurface ? webBoxOf(bandRef.current) : webContainerBoxOf(bandRef.current)),
    [scrollWholeSurface],
  );
  return { bandRef, dragBounds };
}

function WritingSessionSurface({
  loggedSession,
  renderOffer,
  onSession,
  onClearanceChange,
  onIdleDockHeightChange,
  stow,
  // initialMinutes, autoStart and deps belong to the timer alone.
  ...timer
}: WritingSessionSurfaceProps): React.JSX.Element {
  const { note, dismiss, record } = useStandingNote(onSession, loggedSession);
  const layout = useWritingBandLayout(onClearanceChange, onIdleDockHeightChange, {
    empty: stow?.stowed === true && note === null,
  });
  const { bandRef, dragBounds } = useTimerDragBounds(layout.scrollWholeSurface);
  return (
    <View
      ref={bandRef}
      style={writingBandStyle(layout)}
      pointerEvents={layout.unreserved ? 'none' : 'box-none'}
      {...decorativeHidden(layout.unreserved)}
      onLayout={layout.reportBandLayout}
      testID="writing-session-band"
    >
      <ScrollView
        {...writingScrollStyles(layout)}
        // RN Web forces overflow:hidden when scrolling is disabled. A fitting
        // band uses overflow:visible, which lets shadows out without scrolling.
        scrollEnabled={Platform.OS === 'web' || layout.idleDocked || layout.scrollWholeSurface}
        pointerEvents="box-none"
        onLayout={layout.reportLayout}
        onContentSizeChange={layout.reportContentSize}
        keyboardShouldPersistTaps="handled"
        testID="writing-session-band-content"
      >
        <StandingSessionNote
          note={note}
          dismiss={dismiss}
          scrollWholeSurface={layout.scrollWholeSurface}
          renderOffer={renderOffer}
        />
        <WritingTimer
          {...timer}
          onComplete={record}
          onStart={layout.beginFloatingSession}
          withinBand
          stow={stow}
          dragBounds={dragBounds}
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  /**
   * The scroll content spans the band edge to edge, but only the timer and the
   * note inside it should catch a pointer. The ScrollView's own ``box-none``
   * does not reach it: on RN Web that turns off only the scroller's own box and
   * sets its direct children — this container — back to ``auto``, which left an
   * invisible, unclickable strip across the writing beside the timer (#3694).
   */
  passThrough: {
    pointerEvents: 'box-none',
  },
  /**
   * A ScrollView clips even when scrolling is disabled. Keep the warm shadow
   * inside its viewport on every edge, and inset both notes and options from
   * the paper beneath them so they read as tools laid on top of the page.
   */
  shadowClearance: {
    paddingHorizontal: journalSheet.deskPaddingH + SPACING.md,
    // The shadow falls downward, so its lower gutter needs more room than
    // its upper one. Keeping that asymmetry leaves more paper at high zoom.
    paddingTop: SPACING.md,
    paddingBottom: journalSheet.deskPaddingH + SPACING.md,
  },
  /** Let shadows paint outside a fitting band instead of reserving blank space. */
  unclipped:
    Platform.OS === 'web'
      ? ({ overflow: 'visible', overflowX: 'visible', overflowY: 'visible' } as ViewStyle)
      : { overflow: 'visible' },
  unclippedContent: {
    paddingTop: 0,
    paddingBottom: 0,
  },
  content: {
    flexGrow: 0,
    flexShrink: 1,
    maxHeight: '100%',
  },
  band: {
    position: 'absolute',
    // Leave the upper half for page actions. The bottom is a lift applied at
    // render: the resonance-sized baseline, or the lowered gap when the content
    // cannot fit above it. Past even that, the complete surface scrolls,
    // including its summary, Close and timer.
    top: '50%',
    justifyContent: 'flex-end',
    left: 0,
    right: 0,
  },
  /**
   * An untouched phone timer is a quiet tray below the paper, not an overlay.
   * The page takes its measured height off the bottom of the writing column,
   * so it covers nothing inside the sheet; until that height is known it is
   * not painted at all (#3481).
   */
  idleDock: {
    position: 'absolute',
    // React Native Web does not let `undefined` in a later style clear the
    // band's `top: 50%`; CSS `auto` is the explicit reset that makes this a
    // bottom-sized tray instead of a stretched lower-half overlay.
    top: 'auto',
    bottom: 0,
    paddingBottom: IDLE_DOCK_BOTTOM_INSET,
    overflow: 'hidden',
  },
  /** Fill only the available tray height; overflow remains reachable by scroll. */
  idleDockContent: {
    flexShrink: 1,
    minHeight: 0,
  },
});

export default WritingSessionSurface;
