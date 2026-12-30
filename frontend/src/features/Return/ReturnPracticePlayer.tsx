/**
 * ``ReturnPracticePlayer`` — this week of the Return as the Practice tab's
 * active practice (#3973).
 *
 * While an arc runs, the Practice player plays the week's metta in place of
 * the person's own practice, laid out as the player lays out any practice:
 * the identity at the top (the Return's place over the practice's name), the
 * twenty-minute timer centred in the middle on the umber ground, and a quiet
 * footer. Before the bell it names who to send metta to, and in the three
 * weeks that turn toward one other person, asks who that will be; while the
 * timer runs, the week's phrases sit beneath it with a one-line come-to-mind
 * reminder. The full instructions live where any practice's do: Practice
 * details, from the drawer.
 *
 * A sit that runs its full length is noted once on the arc. It counts as one of
 * the week's practices (#4157) without ever being filed as a session of the
 * person's own practice; a note that fails says the sit still happened and
 * offers to try again. Cancelling, or leaving the tab mid-sit,
 * notes nothing and costs nothing. "Done" after a finished sit opens a fresh
 * one. Tokens only.
 */
import React, { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { METTA_PRACTICE_PEOPLE, METTA_PRACTICE_WHOM_LABEL } from './mettaPracticeCopy';
import { mettaComeToMindReminder } from './mettaPracticeCopy';
import {
  METTA_SESSION_NOTED,
  METTA_SESSION_NOTE_FAILED,
  METTA_SESSION_NOTE_RETRY,
  METTA_SESSION_PHRASES,
  METTA_SESSION_PHRASES_LABEL,
  METTA_SESSION_REST,
  METTA_SESSION_SAT_TODAY,
  mettaHoldPrompt,
} from './mettaSessionCopy';
import { RETURN_PRACTICE_DONE, RETURN_PRACTICE_DONE_A11Y, returnHeroPosition } from './returnCopy';
import { METTA_PRACTICE_NAMES } from './returnWeekPractice';
import { useMettaSit, type OnSitComplete, type SitNote } from './useMettaSit';

import type { ReturnArc, ReturnWeek } from '@/api';
import { decorativeHidden } from '@/components/a11yHidden';
import { ContentContainer } from '@/components/layout/ContentContainer';
import { SPACING, colors, editorialType, onShowcase, spacing, touchTarget } from '@/design/tokens';
import type { EngineDeps } from '@/features/Practice/engine/types';
import MeditationTimerView from '@/features/Practice/views/MeditationTimerView';
import { SessionSurfaceProvider, UMBER_SURFACE } from '@/features/Practice/views/sessionSurface';

type Focus = ReturnWeek['focus'];

export interface ReturnPracticePlayerProps {
  /** The running arc: its week, and whether it rests. */
  arc: ReturnArc;
  /** This week of the arc, as the server sends it. */
  week: ReturnWeek;
  /** Whether today's sit is already noted. */
  satToday: boolean;
  /** Note one finished sit; rejects when the note could not be made. */
  onSitComplete: OnSitComplete;
  /** What sits at the player's foot, told whether a sit holds the screen. It stays
   *  mounted across "Done", so work a finished sit began there is not cut short. */
  renderFooter?: (_sitting: boolean) => React.ReactNode;
  /** Clock and adapters for tests; real bells and haptics by default. */
  engineDeps?: EngineDeps;
}

/** The Return's place over the practice's name; the place folds away mid-sit. */
function Identity({
  arc,
  focus,
  collapsed,
}: {
  arc: ReturnArc;
  focus: Focus;
  collapsed: boolean;
}): React.JSX.Element {
  return (
    <View style={styles.identity}>
      {collapsed ? null : (
        <Text style={styles.position} testID="return-practice-position">
          {returnHeroPosition(arc.week, arc.paused)}
        </Text>
      )}
      <Text style={styles.name} accessibilityRole="header" testID="return-practice-name">
        {METTA_PRACTICE_NAMES[focus]}
      </Text>
    </View>
  );
}

/** Who this week's circle holds, and — in weeks 2-4 — who you will choose. */
function WhomToHold({ focus }: { focus: Focus }): React.JSX.Element {
  const holdPrompt = mettaHoldPrompt(focus);
  return (
    <View style={styles.whom} testID="metta-sit-whom">
      <Text style={styles.label}>{METTA_PRACTICE_WHOM_LABEL}</Text>
      {METTA_PRACTICE_PEOPLE[focus].map((person) => (
        <View key={person} style={styles.person}>
          <Text style={styles.bullet} {...decorativeHidden()}>
            {'•'}
          </Text>
          <Text style={styles.personText}>{person}</Text>
        </View>
      ))}
      {holdPrompt === null ? null : (
        <Text style={styles.holdPrompt} testID="metta-sit-hold-prompt">
          {holdPrompt}
        </Text>
      )}
    </View>
  );
}

/** The week's phrases, offered quietly beneath the running timer. */
function Phrases({ focus }: { focus: Focus }): React.JSX.Element {
  return (
    <View style={styles.phrases} testID="metta-sit-phrases">
      <Text style={styles.label}>{METTA_SESSION_PHRASES_LABEL}</Text>
      {METTA_SESSION_PHRASES[focus].map((phrase) => (
        <Text key={phrase} style={styles.phrase}>
          {phrase}
        </Text>
      ))}
      <Text style={styles.quiet} testID="metta-sit-come-to-mind-reminder">
        {mettaComeToMindReminder(focus)}
      </Text>
    </View>
  );
}

/** A quiet text button on the umber ground. */
function QuietButton({
  label,
  a11yLabel,
  onPress,
  testID,
}: {
  label: string;
  a11yLabel: string;
  onPress: () => void;
  testID: string;
}): React.JSX.Element {
  return (
    <TouchableOpacity
      style={styles.quietButton}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={a11yLabel}
      testID={testID}
    >
      <Text style={styles.quietButtonText}>{label}</Text>
    </TouchableOpacity>
  );
}

/** After the bell: rest, whether the sit is noted, and the way to a fresh one. */
function SitRest({ note, onDone }: { note: SitNote; onDone: () => void }): React.JSX.Element {
  return (
    <View style={styles.rest} testID="metta-sit-rest">
      <Text style={styles.phrase}>{METTA_SESSION_REST}</Text>
      {note.status === 'noted' ? (
        <Text style={styles.quiet} accessibilityLiveRegion="polite">
          {METTA_SESSION_NOTED}
        </Text>
      ) : null}
      {note.status === 'failed' ? (
        <>
          <Text style={styles.quiet} accessibilityLiveRegion="polite">
            {METTA_SESSION_NOTE_FAILED}
          </Text>
          <QuietButton
            label={METTA_SESSION_NOTE_RETRY}
            a11yLabel={METTA_SESSION_NOTE_RETRY}
            onPress={note.retry}
            testID="metta-sit-note-retry"
          />
        </>
      ) : null}
      <QuietButton
        label={RETURN_PRACTICE_DONE}
        a11yLabel={RETURN_PRACTICE_DONE_A11Y}
        onPress={onDone}
        testID="return-practice-done"
      />
    </View>
  );
}

/** The quiet mark for a day already sat: a check and a few words, no count. */
function SatTodayMark(): React.JSX.Element {
  return (
    <View style={styles.satToday} testID="return-practice-sat-today">
      <Text style={styles.satTodayCheck} {...decorativeHidden()}>
        ✓
      </Text>
      <Text style={styles.satTodayText}>{METTA_SESSION_SAT_TODAY}</Text>
    </View>
  );
}

type ReturnSitProps = Omit<ReturnPracticePlayerProps, 'renderFooter'> & {
  /** Told whenever a sit takes or gives back the screen. */
  onSitting: (_sitting: boolean) => void;
  onDone: () => void;
};

/** One sit, from the opening to its rest; remounted fresh by "Done". */
function ReturnSit({
  arc,
  week,
  satToday,
  onSitComplete,
  engineDeps,
  onSitting,
  onDone,
}: ReturnSitProps): React.JSX.Element {
  const { state, controls, note } = useMettaSit(onSitComplete, engineDeps);
  const sitting = state.status === 'running' || state.status === 'paused';
  useEffect(() => onSitting(sitting), [onSitting, sitting]);
  return (
    <>
      <Identity arc={arc} focus={week.focus} collapsed={sitting} />
      {state.status === 'idle' ? <WhomToHold focus={week.focus} /> : null}
      <View style={styles.sessionRegion} testID="return-practice-session-region">
        <SessionSurfaceProvider value={UMBER_SURFACE}>
          <MeditationTimerView state={state} controls={controls} />
        </SessionSurfaceProvider>
        {sitting ? <Phrases focus={week.focus} /> : null}
        {state.status === 'complete' ? <SitRest note={note} onDone={onDone} /> : null}
      </View>
      {satToday ? <SatTodayMark /> : null}
    </>
  );
}

function ReturnPracticePlayer({
  renderFooter,
  ...sit
}: ReturnPracticePlayerProps): React.JSX.Element {
  const insets = useSafeAreaInsets();
  const [round, setRound] = useState(0);
  const [sitting, setSitting] = useState(false);
  return (
    <View style={styles.leaf}>
      <ContentContainer fill>
        <ScrollView
          style={styles.leaf}
          contentContainerStyle={styles.scrollContent}
          testID="return-practice-scroll"
        >
          <View
            style={[styles.body, { paddingBottom: insets.bottom }]}
            testID="return-practice-player"
          >
            <ReturnSit
              key={round}
              {...sit}
              onSitting={setSitting}
              onDone={() => setRound((n) => n + 1)}
            />
            {renderFooter?.(sitting)}
          </View>
        </ScrollView>
      </ContentContainer>
    </View>
  );
}

const styles = StyleSheet.create({
  leaf: { flex: 1 },
  // Growth chains down as `flexGrow`, as in the player it stands in for, so
  // the sit centres on a tall viewport and a short one can still scroll.
  scrollContent: { flexGrow: 1 },
  body: { flexGrow: 1, padding: SPACING.md },
  identity: { marginBottom: SPACING.md },
  position: {
    ...editorialType.action,
    color: onShowcase.soft,
    letterSpacing: 1,
    marginBottom: SPACING.sm,
  },
  name: { ...editorialType.display, color: onShowcase.primary },
  whom: { marginBottom: SPACING.md },
  label: {
    ...editorialType.caption,
    color: onShowcase.soft,
    marginBottom: spacing(0.5),
  },
  person: { flexDirection: 'row' },
  bullet: { ...editorialType.body, color: onShowcase.soft, minWidth: spacing(2) },
  personText: { ...editorialType.body, color: onShowcase.primary, flex: 1 },
  holdPrompt: {
    ...editorialType.marginNote,
    color: onShowcase.soft,
    marginTop: spacing(1),
  },
  // The flexible middle: the sit settles centred between identity and footer.
  sessionRegion: { flexGrow: 1, justifyContent: 'center' },
  phrases: { alignItems: 'center', marginTop: spacing(1.5), marginBottom: spacing(2) },
  phrase: { ...editorialType.body, color: onShowcase.primary, textAlign: 'center' },
  quiet: {
    ...editorialType.marginNote,
    color: onShowcase.soft,
    textAlign: 'center',
    marginTop: spacing(1),
  },
  rest: { alignItems: 'center', marginTop: spacing(1.5) },
  quietButton: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    marginTop: spacing(1),
    alignItems: 'center',
    justifyContent: 'center',
  },
  quietButtonText: { ...editorialType.action, color: onShowcase.soft },
  satToday: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing(0.75),
    marginTop: SPACING.md,
  },
  satTodayCheck: { ...editorialType.action, color: colors.tier.clear },
  satTodayText: { ...editorialType.marginNote, color: onShowcase.soft },
});

export default ReturnPracticePlayer;
