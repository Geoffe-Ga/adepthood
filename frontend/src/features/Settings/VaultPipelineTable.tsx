/**
 * The stage table at the top of the Corpus dashboard: what has been done with
 * the Corpus, one row per stage, each on one line.
 *
 * A row is the stage's name, a status of a word or two (with its count where
 * one is known), and -- where the stage is short of done -- its own button:
 * "Retry" for a stage that didn't finish or is waiting for AI, "Complete" for
 * one that is partly done, unconfirmed, held back or not run. A stage waiting
 * for AI also gets one line under the table saying what it needs. A press asks the server for that
 * one stage (``POST /vault/pipeline/stages/{stage}/run``) and the row reads
 * "Running" at once; the dashboard is then read again, so the row shows what
 * the server recorded and the screen's own polling follows it. A press the
 * server refuses puts the row back as it was and says why in one line under
 * the table.
 *
 * One stage runs at a time, so while any is going the other rows' buttons are
 * dimmed rather than left to be refused. Nothing here is a score: a count is a
 * count, and a row with nothing to do has no button.
 *
 * Classified is followed by "Read for praxis" when its newest pass kept a count
 * the model gave (#3814): how many fragments it marked, or "Nothing new". It is
 * read inside classification, so it is not a stage of its own and never has a
 * button.
 */
import {
  Check,
  Circle,
  CircleAlert,
  CircleDashed,
  CircleQuestionMark,
  CircleSlash,
  Clock,
  Hourglass,
  LoaderCircle,
  type LucideIcon,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { StyleSheet, Text, useWindowDimensions, View, type TextStyle } from 'react-native';

import { refreshVaultPipeline } from './useVaultPipeline';
import {
  lastPassLine,
  PASS_TABLE_STATUS_HEADING,
  PASS_TABLE_STEP_HEADING,
  passWaitingForAi,
  passAction,
  passActionAccessibilityLabel,
  passActionLabel,
  passLine,
  passStageLabel,
  passStatusLabel,
  STAGE_RUN_FAILED,
  stageRunRefusalLine,
  VAULT_DASHBOARD_NO_PASSES,
  type PassState,
  type PassSummary,
} from './vaultDashboardCopy';
import {
  isLadderStage,
  isPipelineBusy,
  passDaysAgo,
  passSummary,
  passTableRows,
  praxisPass,
  shortDay,
  stageRunsShown,
} from './vaultDashboardModel';

import { ApiError, vault, type StageRun, type VaultPipeline, type VaultPipelineStage } from '@/api';
import { Button } from '@/components/Button';
import { Glyph } from '@/components/Glyph';
import { TurningGlyph } from '@/components/TurningGlyph';
import {
  accent,
  BORDER_RADIUS,
  breakpoints,
  ink,
  rhythm,
  SPACING,
  surface,
  touchTarget,
  type as typeRamp,
} from '@/design/tokens';
import { useKeyConsent } from '@/features/Seed/useKeyConsent';
import { detectDeviceTimezone, formatTimeInTZ } from '@/utils/dateUtils';

/**
 * The width a row's button column keeps, whether or not the row has a button,
 * so every status starts on one edge and every button ends on one. Wide enough
 * for "Complete" at the interactive text floor with a finger's padding.
 */
const ACTION_COLUMN_WIDTH = 88;
/** The same column where the row has room to spare: more air around the word. */
const ACTION_COLUMN_ROOMY_WIDTH = 96;
/** The width a status keeps beside a button: "Didn't finish" at a phone's caption size. */
const STATUS_COLUMN_WIDTH = 74;
/** The caption size {@link STATUS_COLUMN_WIDTH} was measured at: a phone's. */
const STATUS_COLUMN_CAPTION_SIZE = 13;
/** The status mark's box, kept on every row so the status words share one edge. */
const STATUS_MARK_ROOM = 18;
/**
 * From this width up a row has room for the status mark beside its words and
 * a wider button. On a narrower phone the words alone carry the status, so the
 * stage's name is never cut short to make room for decoration.
 */
const ROOMY_MIN_WIDTH = breakpoints.sm + SPACING.xxl;

function actionWidth(roomy: boolean): number {
  return roomy ? ACTION_COLUMN_ROOMY_WIDTH : ACTION_COLUMN_WIDTH;
}

/**
 * The status column at this caption size. The type ramp sets captions larger on
 * a wider window, so the column grows with them and no status is cut short.
 */
function statusWidth(captionSize: number): number {
  return Math.ceil((STATUS_COLUMN_WIDTH * captionSize) / STATUS_COLUMN_CAPTION_SIZE);
}

/** The status and button columns together, with the mark's room when it is drawn. */
function trailingWidth(roomy: boolean, captionSize: number): number {
  const columns = statusWidth(captionSize) + SPACING.sm + actionWidth(roomy);
  return roomy ? columns + STATUS_MARK_ROOM : columns;
}

const STATUS_MARKS: Readonly<Record<PassState, LucideIcon>> = {
  done: Check,
  running: LoaderCircle,
  partly: CircleDashed,
  unfinished: CircleAlert,
  waitingForAi: Hourglass,
  cannotYet: CircleSlash,
  unconfirmed: CircleQuestionMark,
  deferred: Clock,
  waitingOnLinks: Clock,
  unrun: Circle,
};

const STATUS_INK: Readonly<Record<PassState, string>> = {
  done: ink.primary,
  running: accent.primary,
  partly: ink.soft,
  unfinished: accent.strong,
  waitingForAi: ink.soft,
  cannotYet: ink.soft,
  unconfirmed: ink.soft,
  deferred: ink.soft,
  waitingOnLinks: ink.soft,
  unrun: ink.muted,
};

/** The line a press that did not start its stage came back with. */
function refusalOf(error: unknown): string {
  return error instanceof ApiError
    ? stageRunRefusalLine(error.status, error.detail)
    : STAGE_RUN_FAILED;
}

interface StageLaunch {
  /** The stage a press is still being answered for, read as running meanwhile. */
  launching: VaultPipelineStage | null;
  /** Why the last press did not start its stage, or null. */
  note: string | null;
  launch: (_stage: VaultPipelineStage) => void;
}

/** Asks the owner whether one press may spend their own key. */
type AskKeyConsent = () => Promise<boolean>;

/**
 * The stages a press may spend the owner's own key on, each with the question
 * it asks: classification (#3815) and the voice pass (#3816; ADR 0009,
 * amendment 2026-12-22). A linker is never asked.
 */
type KeyedAsks = Readonly<Partial<Record<VaultPipelineStage, AskKeyConsent>>>;

/**
 * One press, one request. The row reads as running from the press until the
 * dashboard has been read again, so there is no moment where a stage the
 * server has queued shows its old status; a refused press ends it at once.
 *
 * A classification or voice press first asks whether it may use the owner's
 * own key (#3815) -- the question answers no at once, unseen, when there is no
 * key the storage would spend -- and sends the key only on a yes. Every other
 * stage is sent at once and never carries a key.
 */
function useStageLaunch(keyedAsks: KeyedAsks): StageLaunch {
  const [launching, setLaunching] = useState<VaultPipelineStage | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const settle = useCallback((sentence: string | null) => {
    void refreshVaultPipeline().then(() => {
      if (!mounted.current) return;
      setNote(sentence);
      setLaunching(null);
    });
  }, []);
  const launch = useCallback(
    (stage: VaultPipelineStage) => {
      setLaunching(stage);
      setNote(null);
      const send = (useKey: boolean): void => {
        void vault.runPipelineStage(stage, undefined, useKey ? { useKey } : undefined).then(
          () => settle(null),
          (error: unknown) => settle(refusalOf(error)),
        );
      };
      const ask = keyedAsks[stage];
      if (ask === undefined) {
        send(false);
      } else {
        void ask().then(send);
      }
    },
    [settle, keyedAsks],
  );
  return { launching, note, launch };
}

/** The column names, on the same edges as the cells beneath them. */
const HeaderRow = ({ marked }: { marked: boolean }): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  return (
    <View style={styles.header} role="row">
      <Text style={[t.caption, styles.headerCell, styles.stage]} role="columnheader">
        {PASS_TABLE_STEP_HEADING}
      </Text>
      <View style={[styles.trailing, { width: trailingWidth(marked, t.caption.fontSize) }]}>
        <Text
          style={[t.caption, styles.headerCell, marked ? styles.statusHeadMarked : null]}
          role="columnheader"
        >
          {PASS_TABLE_STATUS_HEADING}
        </Text>
      </View>
    </View>
  );
};

/** A row's status: its mark where there is room, turning while the stage runs, and its word or two, on one line. */
const StatusCell = ({
  pass,
  marked,
}: {
  pass: PassSummary;
  marked: boolean;
}): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const tone: TextStyle = { color: STATUS_INK[pass.state] };
  const Mark = pass.state === 'running' ? TurningGlyph : Glyph;
  return (
    <View style={styles.status} role="cell">
      {marked ? (
        <View style={styles.markRoom}>
          <Mark icon={STATUS_MARKS[pass.state]} textStyle={[t.caption, tone]} />
        </View>
      ) : null}
      <Text
        style={[t.caption, styles.statusText, styles.numerals, tone]}
        numberOfLines={1}
        accessibilityLabel={passLine(pass)}
        testID={`vault-pass-status-${pass.stage}`}
      >
        {passStatusLabel(pass)}
      </Text>
    </View>
  );
};

interface RowProps {
  pass: PassSummary;
  first: boolean;
  marked: boolean;
  /** Whether a press may be offered at all: a Corpus is connected to run it. */
  offered: boolean;
  /** Whether a stage is going, so this row's button waits its turn. */
  waiting: boolean;
  onLaunch: (_stage: VaultPipelineStage) => void;
}

/** One stage: its name, its status, and its button when it is short of done. */
const StageRow = ({
  pass,
  first,
  marked,
  offered,
  waiting,
  onLaunch,
}: RowProps): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const { stage } = pass;
  const action = offered && isLadderStage(stage) ? passAction(pass.state) : null;
  return (
    <View
      style={[styles.row, first ? styles.firstRow : null]}
      role="row"
      testID={`vault-pass-${stage}`}
    >
      <Text
        style={[t.label, styles.stage, styles.stageName]}
        numberOfLines={1}
        role="cell"
        testID={`vault-pass-name-${stage}`}
      >
        {passStageLabel(stage)}
      </Text>
      <View style={[styles.trailing, { width: trailingWidth(marked, t.caption.fontSize) }]}>
        <StatusCell pass={pass} marked={marked} />
        {action !== null && isLadderStage(stage) ? (
          <View style={{ width: actionWidth(marked) }} role="cell">
            <Button
              label={passActionLabel(action)}
              accessibilityLabel={passActionAccessibilityLabel(action, stage)}
              variant="secondary"
              onPress={() => onLaunch(stage)}
              disabled={waiting}
              testID={`vault-pass-action-${stage}`}
              style={styles.action}
            />
          </View>
        ) : null}
      </View>
    </View>
  );
};

/** The newest pass's time, and its day when not today, in the device's own clock, under the rows. */
const LastPass = ({ runs }: { runs: readonly StageRun[] }): React.JSX.Element | null => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const newest = runs[0];
  if (newest === undefined) return null;
  const timeZone = detectDeviceTimezone();
  const line = lastPassLine(
    formatTimeInTZ(new Date(newest.ran_at), timeZone),
    passDaysAgo(newest.ran_at, new Date(), timeZone),
    shortDay(newest.ran_at, timeZone),
  );
  return (
    <Text
      style={[t.caption, styles.foot, styles.numerals]}
      numberOfLines={1}
      testID="vault-pass-last"
    >
      {line}
    </Text>
  );
};

/**
 * What a stage waiting for AI needs, in full, once under the table however
 * many rows are waiting: the row itself has room for two words. It may wrap.
 * Classification and Voice ask in their own words, each said once.
 */
const WaitingForAiNote = ({ rows }: { rows: readonly PassSummary[] }): React.JSX.Element | null => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const asks = [
    ...new Set(
      rows.filter((row) => row.state === 'waitingForAi').map((row) => passWaitingForAi(row.stage)),
    ),
  ];
  if (asks.length === 0) return null;
  return (
    <Text style={[t.caption, styles.note]} testID="vault-pass-waiting-for-ai">
      {asks.join(' ')}
    </Text>
  );
};

/**
 * The key asks of the two keyed rows, each in its own words, and their dialogs:
 * classification asks to sort, the voice pass to learn the owner's voice.
 */
function useKeyedAsks(): { keyedAsks: KeyedAsks; dialogs: React.JSX.Element } {
  const sortConsent = useKeyConsent('retry');
  const voiceConsent = useKeyConsent('voice');
  const keyedAsks = useMemo<KeyedAsks>(
    () => ({ classify: sortConsent.ask, voice: voiceConsent.ask }),
    [sortConsent.ask, voiceConsent.ask],
  );
  const dialogs = (
    <>
      {sortConsent.dialog}
      {voiceConsent.dialog}
    </>
  );
  return { keyedAsks, dialogs };
}

/** The passes adepthood ran, newest of each stage, as a table with a button per row. */
export function PassTable({ answer }: { answer: VaultPipeline }): React.JSX.Element {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const { keyedAsks, dialogs } = useKeyedAsks();
  const { launching, note, launch } = useStageLaunch(keyedAsks);
  const runs = stageRunsShown(answer);
  const rows = passTableRows(passSummary(runs, answer.vault?.jobs ?? []), praxisPass(runs)).map(
    (row): PassSummary => (row.stage === launching ? { ...row, state: 'running' } : row),
  );
  if (rows.length === 0) {
    return <Text style={[t.body, styles.paragraph]}>{VAULT_DASHBOARD_NO_PASSES}</Text>;
  }
  const marked = width >= ROOMY_MIN_WIDTH;
  const offered = answer.vault_status !== 'not_connected';
  const waiting = launching !== null || isPipelineBusy(answer);
  return (
    <View style={styles.block}>
      <View style={styles.card} role="table" testID="vault-dashboard-passes">
        <HeaderRow marked={marked} />
        {rows.map((row, index) => (
          <StageRow
            key={row.stage}
            pass={row}
            first={index === 0}
            marked={marked}
            offered={offered}
            waiting={waiting}
            onLaunch={launch}
          />
        ))}
        <LastPass runs={runs} />
      </View>
      <WaitingForAiNote rows={rows} />
      {dialogs}
      {note ? (
        <Text
          style={[t.caption, styles.note]}
          numberOfLines={1}
          accessibilityLiveRegion="polite"
          testID="vault-pass-note"
        >
          {note}
        </Text>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  block: {
    marginBottom: rhythm.blockGap,
  },
  paragraph: {
    color: ink.primary,
    marginBottom: rhythm.blockGap,
  },
  card: {
    backgroundColor: surface.raised,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.md,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: 'hidden',
  },
  header: {
    alignItems: 'center',
    backgroundColor: surface.sunken,
    columnGap: SPACING.sm,
    flexDirection: 'row',
    paddingLeft: SPACING.md,
    paddingRight: SPACING.sm,
    paddingVertical: SPACING.xs,
  },
  headerCell: {
    color: ink.muted,
  },
  statusHeadMarked: {
    paddingLeft: STATUS_MARK_ROOM,
  },
  row: {
    alignItems: 'center',
    borderTopColor: surface.hairline,
    borderTopWidth: StyleSheet.hairlineWidth,
    columnGap: SPACING.sm,
    flexDirection: 'row',
    minHeight: touchTarget.minimum + SPACING.sm,
    // The button sits a little nearer the card's edge than the names do, which
    // is what leaves a 360px phone room for the longest name beside it.
    paddingLeft: SPACING.md,
    paddingRight: SPACING.sm,
  },
  firstRow: {
    borderTopWidth: 0,
  },
  stage: {
    flex: 1,
    flexShrink: 1,
  },
  stageName: {
    color: ink.primary,
  },
  trailing: {
    alignItems: 'center',
    columnGap: SPACING.sm,
    flexDirection: 'row',
  },
  status: {
    alignItems: 'center',
    flex: 1,
    flexDirection: 'row',
    flexShrink: 1,
  },
  markRoom: {
    width: STATUS_MARK_ROOM,
  },
  statusText: {
    flexShrink: 1,
  },
  numerals: {
    fontVariant: ['tabular-nums'],
  },
  action: {
    minHeight: touchTarget.minimum,
    paddingHorizontal: SPACING.sm,
    paddingVertical: SPACING.xs,
  },
  foot: {
    borderTopColor: surface.hairline,
    borderTopWidth: StyleSheet.hairlineWidth,
    color: ink.muted,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
  },
  note: {
    color: ink.soft,
    marginTop: SPACING.sm,
  },
});
