/**
 * ``MettaSessionModal`` — the Return's daily sit (#3951): twenty minutes of
 * loving-kindness on this week's focus, timed by the shared Practice ritual
 * engine (no second timer) on the calm session surface.
 *
 * It opens on the week's number, title and framing from ``GET /metta-return``,
 * plus "who will you hold this week?" in the three weeks that turn toward one
 * other person, and — before the bell — the week's practice (#3962): who to
 * send metta to, the basic instructions, and what to do when someone else
 * comes to mind. While the timer runs, the week's phrases sit quietly beneath
 * it with a one-line come-to-mind reminder. A sit that runs its full length is noted once through ``onSitComplete``;
 * a note that fails says the sit still happened and offers to try again with
 * the same instants. Closing or cancelling early notes nothing and costs
 * nothing, and re-opening always starts fresh. Reduced-motion-safe; tokens only.
 */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Modal, ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import {
  METTA_PRACTICE_COME_TO_MIND_LABEL,
  METTA_PRACTICE_PEOPLE,
  METTA_PRACTICE_STEPS,
  METTA_PRACTICE_STEPS_LABEL,
  METTA_PRACTICE_WHOM_LABEL,
  mettaComeToMind,
  mettaComeToMindReminder,
} from './mettaPracticeCopy';
import {
  METTA_SESSION_BEGIN,
  METTA_SESSION_CLOSE,
  METTA_SESSION_CLOSE_A11Y,
  METTA_SESSION_NOTED,
  METTA_SESSION_NOTE_FAILED,
  METTA_SESSION_NOTE_RETRY,
  METTA_SESSION_PHRASES,
  METTA_SESSION_PHRASES_LABEL,
  METTA_SESSION_REST,
  mettaHoldPrompt,
  mettaSessionWeekLabel,
} from './mettaSessionCopy';

import type { ReturnWeek } from '@/api';
import {
  BORDER_RADIUS,
  SPACING,
  colors,
  editorialType,
  journalLayout,
  spacing,
  touchTarget,
} from '@/design/tokens';
import { createExpoAudioAdapter } from '@/features/Practice/engine/adapters/audio';
import { createExpoHapticsAdapter } from '@/features/Practice/engine/adapters/haptics';
import type {
  EngineDeps,
  EngineStatus,
  MeditationTimerConfig,
} from '@/features/Practice/engine/types';
import { useKeepAwakeWhileRunning } from '@/features/Practice/engine/useKeepAwakeWhileRunning';
import { useRitualEngine } from '@/features/Practice/engine/useRitualEngine';
import RitualControlsBar from '@/features/Practice/views/RitualControlsBar';
import { CALM_SURFACE, SessionSurfaceProvider } from '@/features/Practice/views/sessionSurface';
import { SessionContainer, SessionTimerLabel } from '@/features/Practice/views/shared';
import { useReducedMotion } from '@/hooks/useReducedMotion';

/** The Return's daily sit: twenty minutes, per the owner's "20 min, classic foci". */
export const METTA_SIT_MINUTES = 20;

/** A bell to open the sit and one to close it, so eyes can stay shut throughout. */
const SIT_CONFIG: MeditationTimerConfig = {
  mode: 'meditation_timer',
  duration_minutes: METTA_SIT_MINUTES,
  start_bell: true,
  end_bell: true,
};

export interface MettaSessionModalProps {
  visible: boolean;
  /** This week of the Return, as the server sends it. */
  week: ReturnWeek;
  onClose: () => void;
  /** Note one finished sit; rejects when the note could not be made. */
  onSitComplete: (_startedAt: string, _endedAt: string) => Promise<void>;
  /** Clock and adapters for tests; real bells and haptics by default. */
  engineDeps?: EngineDeps;
}

/** The two instants of one finished sit, as sent to the server. */
interface SitWindow {
  startedAt: string;
  endedAt: string;
}

type NoteStatus = 'none' | 'noting' | 'noted' | 'failed';

/** The engine's adapters: injected ones when given, else real bells and haptics. */
function useSitEngineDeps(injected: EngineDeps | undefined): EngineDeps {
  const [haptics] = useState(() => injected?.haptics ?? createExpoHapticsAdapter());
  const [audio] = useState(() => injected?.audio ?? createExpoAudioAdapter());
  useEffect(() => () => audio.dispose?.(), [audio]);
  return useMemo(() => ({ ...injected, haptics, audio }), [injected, haptics, audio]);
}

/**
 * Watch the engine's status for one sit's two instants: the first moment it
 * runs, and the moment it completes. A cancel back to idle forgets the start,
 * so only a sit that ran its full length yields a window.
 */
function useSitWindow(status: EngineStatus, now: () => number): SitWindow | null {
  const startedAtRef = useRef<number | null>(null);
  const [sit, setSit] = useState<SitWindow | null>(null);
  useEffect(() => {
    if (status === 'idle') {
      startedAtRef.current = null;
      return;
    }
    if (status === 'running' && startedAtRef.current === null) {
      startedAtRef.current = now();
      return;
    }
    if (status === 'complete' && startedAtRef.current !== null) {
      const startedAt = new Date(startedAtRef.current).toISOString();
      startedAtRef.current = null;
      setSit({ startedAt, endedAt: new Date(now()).toISOString() });
    }
  }, [status, now]);
  return sit;
}

/**
 * Note a finished sit once, and offer to retry the same window if it fails.
 * ``onSitComplete`` is read through a ref so a fresh callback from a parent
 * render can never re-note a sit already noted.
 */
function useSitNote(
  sit: SitWindow | null,
  onSitComplete: MettaSessionModalProps['onSitComplete'],
): { status: NoteStatus; retry: () => void } {
  const [status, setStatus] = useState<NoteStatus>('none');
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

/** The week's eyebrow, title, framing and — in weeks 2-4 — who to hold. */
function WeekHeader({ week }: { week: ReturnWeek }): React.JSX.Element {
  const holdPrompt = mettaHoldPrompt(week.focus);
  return (
    <View style={styles.header}>
      <Text style={styles.eyebrow}>{mettaSessionWeekLabel(week.week_number)}</Text>
      <Text style={styles.title} accessibilityRole="header">
        {week.title}
      </Text>
      <Text style={styles.framing}>{week.framing}</Text>
      {holdPrompt ? (
        <Text style={styles.holdPrompt} testID="metta-sit-hold-prompt">
          {holdPrompt}
        </Text>
      ) : null}
    </View>
  );
}

/** One captioned block of the week's practice guide. */
function GuideSection({
  label,
  testID,
  children,
}: {
  label: string;
  testID: string;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <View style={styles.guideSection} testID={testID}>
      <Text style={styles.guideLabel} accessibilityRole="header">
        {label}
      </Text>
      {children}
    </View>
  );
}

/** Who this week's circle holds — the part of the practice that changes weekly (#3962). */
function WhomToHold({ focus }: { focus: ReturnWeek['focus'] }): React.JSX.Element {
  return (
    <View style={styles.guide}>
      <GuideSection label={METTA_PRACTICE_WHOM_LABEL} testID="metta-sit-whom">
        {METTA_PRACTICE_PEOPLE[focus].map((person) => (
          <View key={person} style={styles.step}>
            <Text style={styles.stepNumber}>{'\u2022'}</Text>
            <Text style={styles.stepText}>{person}</Text>
          </View>
        ))}
      </GuideSection>
    </View>
  );
}

/**
 * The basic instructions and the come-to-mind refinement (#3962), kept below
 * the Begin control as a reference so a familiar sit can start at once.
 */
function SitGuide({ focus }: { focus: ReturnWeek['focus'] }): React.JSX.Element {
  return (
    <View style={styles.guide}>
      <GuideSection label={METTA_PRACTICE_STEPS_LABEL} testID="metta-sit-steps">
        {METTA_PRACTICE_STEPS.map((step, index) => (
          <View key={step} style={styles.step}>
            <Text style={styles.stepNumber}>{`${index + 1}.`}</Text>
            <Text style={styles.stepText}>{step}</Text>
          </View>
        ))}
      </GuideSection>
      <GuideSection label={METTA_PRACTICE_COME_TO_MIND_LABEL} testID="metta-sit-come-to-mind">
        <Text style={styles.guideLine}>{mettaComeToMind(focus)}</Text>
      </GuideSection>
    </View>
  );
}

/** The week's phrases, offered quietly beneath the running timer. */
function Phrases({ focus }: { focus: ReturnWeek['focus'] }): React.JSX.Element {
  return (
    <View style={styles.phrases} testID="metta-sit-phrases">
      <Text style={styles.phrasesLabel}>{METTA_SESSION_PHRASES_LABEL}</Text>
      {METTA_SESSION_PHRASES[focus].map((phrase) => (
        <Text key={phrase} style={styles.phrase}>
          {phrase}
        </Text>
      ))}
      <Text style={styles.reminder} testID="metta-sit-come-to-mind-reminder">
        {mettaComeToMindReminder(focus)}
      </Text>
    </View>
  );
}

/** After the bell: rest, and whether the sit has been noted on today. */
function SitRest({ note }: { note: ReturnType<typeof useSitNote> }): React.JSX.Element {
  return (
    <View style={styles.rest} testID="metta-sit-rest">
      <Text style={styles.restText}>{METTA_SESSION_REST}</Text>
      {note.status === 'noted' ? (
        <Text style={styles.noted} accessibilityLiveRegion="polite">
          {METTA_SESSION_NOTED}
        </Text>
      ) : null}
      {note.status === 'failed' ? (
        <>
          <Text style={styles.noted} accessibilityLiveRegion="polite">
            {METTA_SESSION_NOTE_FAILED}
          </Text>
          <TouchableOpacity
            style={styles.quietButton}
            onPress={note.retry}
            accessibilityRole="button"
            accessibilityLabel={METTA_SESSION_NOTE_RETRY}
            testID="metta-sit-note-retry"
          >
            <Text style={styles.quietButtonText}>{METTA_SESSION_NOTE_RETRY}</Text>
          </TouchableOpacity>
        </>
      ) : null}
    </View>
  );
}

/** One sit, mounted only while the modal is open so each opening starts fresh. */
function SitSession({
  week,
  onClose,
  onSitComplete,
  engineDeps,
}: Omit<MettaSessionModalProps, 'visible'>): React.JSX.Element {
  const deps = useSitEngineDeps(engineDeps);
  const [state, controls] = useRitualEngine(SIT_CONFIG, deps);
  useKeepAwakeWhileRunning(state.status);
  const now = deps.now ?? Date.now;
  const note = useSitNote(useSitWindow(state.status, now), onSitComplete);
  const complete = state.status === 'complete';
  const idle = state.status === 'idle';
  return (
    <SessionContainer testID="metta-session-container" style={styles.card}>
      <ScrollView contentContainerStyle={styles.scroll} showsVerticalScrollIndicator={false}>
        <WeekHeader week={week} />
        {idle ? <WhomToHold focus={week.focus} /> : null}
        {complete ? null : (
          <SessionTimerLabel ms={state.remainingMs ?? 0} testID="metta-sit-timer" />
        )}
        {state.status === 'running' || state.status === 'paused' ? (
          <Phrases focus={week.focus} />
        ) : null}
        <RitualControlsBar
          status={state.status}
          controls={controls}
          startLabel={METTA_SESSION_BEGIN}
        />
        {idle ? <SitGuide focus={week.focus} /> : null}
        {complete ? <SitRest note={note} /> : null}
        <TouchableOpacity
          style={styles.quietButton}
          onPress={onClose}
          accessibilityRole="button"
          accessibilityLabel={METTA_SESSION_CLOSE_A11Y}
          testID="metta-session-close"
        >
          <Text style={styles.quietButtonText}>{METTA_SESSION_CLOSE}</Text>
        </TouchableOpacity>
      </ScrollView>
    </SessionContainer>
  );
}

function MettaSessionModal({ visible, ...session }: MettaSessionModalProps): React.JSX.Element {
  const reducedMotion = useReducedMotion();
  return (
    <Modal
      visible={visible}
      transparent
      animationType={reducedMotion ? 'none' : 'fade'}
      onRequestClose={session.onClose}
      testID="metta-session-modal"
    >
      <View style={styles.scrim}>
        <SessionSurfaceProvider value={CALM_SURFACE}>
          {visible ? <SitSession {...session} /> : null}
        </SessionSurfaceProvider>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  scrim: {
    flex: 1,
    backgroundColor: colors.mystical.overlay,
    justifyContent: 'center',
    paddingHorizontal: SPACING.xl,
    paddingVertical: SPACING.xl,
  },
  card: {
    borderRadius: BORDER_RADIUS.lg,
    maxHeight: '100%',
    // Hold the framing to the journal's reading measure on wide web.
    width: '100%',
    maxWidth: journalLayout.pageMaxWidth,
    alignSelf: 'center',
  },
  scroll: {
    alignItems: 'center',
  },
  header: {
    alignItems: 'center',
    marginBottom: spacing(2),
  },
  eyebrow: {
    ...editorialType.caption,
    color: CALM_SURFACE.textSoft,
    textAlign: 'center',
  },
  title: {
    ...editorialType.title,
    color: CALM_SURFACE.text,
    textAlign: 'center',
    marginTop: spacing(0.5),
  },
  framing: {
    ...editorialType.body,
    color: CALM_SURFACE.text,
    textAlign: 'center',
    marginTop: spacing(1),
  },
  holdPrompt: {
    ...editorialType.marginNote,
    color: CALM_SURFACE.textSoft,
    textAlign: 'center',
    marginTop: spacing(1.5),
  },
  guide: {
    alignSelf: 'stretch',
    marginBottom: spacing(1.5),
  },
  guideSection: {
    marginTop: spacing(2),
  },
  guideLabel: {
    ...editorialType.caption,
    color: CALM_SURFACE.textSoft,
    marginBottom: spacing(0.5),
  },
  guideLine: {
    ...editorialType.body,
    color: CALM_SURFACE.text,
  },
  step: {
    flexDirection: 'row',
  },
  stepNumber: {
    ...editorialType.body,
    color: CALM_SURFACE.textSoft,
    minWidth: spacing(2.5),
  },
  stepText: {
    ...editorialType.body,
    color: CALM_SURFACE.text,
    flex: 1,
  },
  reminder: {
    ...editorialType.marginNote,
    color: CALM_SURFACE.textSoft,
    textAlign: 'center',
    marginTop: spacing(1),
  },
  phrases: {
    alignItems: 'center',
    marginTop: spacing(1.5),
    marginBottom: spacing(2),
  },
  phrasesLabel: {
    ...editorialType.caption,
    color: CALM_SURFACE.textSoft,
    marginBottom: spacing(0.5),
  },
  phrase: {
    ...editorialType.body,
    color: CALM_SURFACE.text,
    textAlign: 'center',
  },
  rest: {
    alignItems: 'center',
    marginTop: spacing(1.5),
  },
  restText: {
    ...editorialType.body,
    color: CALM_SURFACE.text,
    textAlign: 'center',
  },
  noted: {
    ...editorialType.marginNote,
    color: CALM_SURFACE.textSoft,
    textAlign: 'center',
    marginTop: spacing(1),
  },
  quietButton: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    marginTop: spacing(1.5),
    alignItems: 'center',
    justifyContent: 'center',
  },
  quietButtonText: {
    ...editorialType.action,
    color: CALM_SURFACE.textSoft,
  },
});

export default MettaSessionModal;
