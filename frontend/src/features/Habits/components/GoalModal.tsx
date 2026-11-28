import { Check, ChevronLeft, ChevronRight, Folder, Pencil } from 'lucide-react-native';
import React, { useState, useRef, useEffect } from 'react';
import {
  Modal,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  StyleSheet,
} from 'react-native';
import type {
  GestureResponderHandlers,
  LayoutChangeEvent,
  PanResponderInstance,
  TextStyle,
} from 'react-native';

import { goalGroups as goalGroupsApi, type ApiGoalGroup } from '../../../api';
import { decorativeHidden } from '../../../components/a11yHidden';
import { Button } from '../../../components/Button';
import { useAuth } from '../../../context/AuthContext';
import {
  colors,
  editorialType,
  spacing,
  SPACING,
  STAGE_COLORS,
  shadows,
  touchTarget,
} from '../../../design/tokens';
import useResponsive from '../../../design/useResponsive';
import { addDaysInTZ, dayKeyInTZ, todayInUserTZ } from '../../../utils/dateUtils';
import {
  FREQUENCY_UNITS,
  LINKED_HABIT_FREQUENCY_UNITS,
  LINKED_HABIT_TARGET_UNITS,
  TARGET_UNITS,
} from '../constants';
import { TIER_LABELS, type TierType } from '../goalMarker';
import styles from '../Habits.styles';
import type { GoalModalProps, Goal } from '../Habits.types';
import {
  getMarkerPositions,
  getProgressBarColor,
  getProgressPercentage,
  getTierColor,
  isGoalAchieved,
  completionDayKey,
  targetForMarkerPercent,
  unitsInCurrentPeriod,
} from '../HabitUtils';
import { useLinkedHabitIds } from '../hooks/useLinkedHabitIds';
import { useStarFill, type StarFill, type StarFillControls } from '../hooks/useStarFill';
import { createMarkerPanResponder, type DraggableTier, type MarkerDragPort } from '../markerDrag';
import { STAR_LONG_PRESS_MS } from '../starFill';
import {
  TierMarkerOverlay,
  type MarkerInteraction,
  type TierMarkerSpec,
} from '../TierMarkerOverlay';

import ConfirmDialog from './ConfirmDialog';
import HabitEmojiPicker from './HabitEmojiPicker';
import { GOAL_CLOSE_LABEL } from './modalCloseLabels';
import ModalHeader from './ModalHeader';

/** Height of the goal progress bar; tier star markers are centered on it. */
const MODAL_BAR_HEIGHT = 12;

const tooltipTextStyle: TextStyle = {
  fontSize: 10,
  color: '#333',
  fontFamily: 'serif',
  fontStyle: 'italic',
  letterSpacing: 0.5,
};

const singularizeGoalUnit = (unit: string): string => {
  if (unit === 'calories') return 'calorie';
  return unit.endsWith('s') ? unit.slice(0, -1) : unit;
};

const targetPhrase = (goal: Goal, target: number): string => {
  const unit = target === 1 ? singularizeGoalUnit(goal.target_unit) : goal.target_unit;
  return `${target} ${unit}`;
};

/**
 * Describe a tier goal as one plain-language target-and-cadence sentence:
 * "10 minutes a day", "1 session, 4 times a week" (#3154).
 */
export const describeCadence = (goal: Goal, target = goal.target): string => {
  const targetText = targetPhrase(goal, target);
  if (goal.frequency_unit === 'per_session') return `${targetText} per session`;
  if (goal.frequency_unit === 'per_day' && goal.frequency === 1) return `${targetText} a day`;

  const period = goal.frequency_unit.replace(/^per_/, '').replace(/_/g, ' ');
  const repetition = goal.frequency === 1 ? 'once' : `${goal.frequency} times`;
  return `${targetText}, ${repetition} a ${period}`;
};

/** Why a timer-fed habit's editor offers only two units (#3154). */
export const LINKED_HABIT_UNITS_NOTE =
  'Logged automatically by the timer — minutes, or one session per sitting.';

/**
 * The chips a timer-fed habit's row offers: the allowed values, plus the
 * habit's current one when it predates the link (a legacy "reps" habit), so
 * the user can see what it is and move it off. Kept in the canonical order.
 */
const timerFedOptions = (
  all: readonly string[],
  allowed: readonly string[],
  selected: string,
): string[] => all.filter((option) => allowed.includes(option) || option === selected);

const cadenceAfterTarget = (goal: Goal): string =>
  describeCadence(goal).slice(String(goal.target).length + 1);

const formatGoalTooltip = (goal: Goal | undefined): string => {
  if (!goal) return '';
  const label = TIER_LABELS[goal.tier] ?? goal.tier;
  return `${label} · ${describeCadence(goal)}`;
};

/** A modal marker spec carries its resolved `Goal` and (for draggable tiers) pan handlers. */
interface ModalMarkerSpec extends TierMarkerSpec {
  goal: Goal | undefined;
  panHandlers?: GestureResponderHandlers;
}

interface GoalProgressBarProps {
  progressPercentage: number;
  progressBarColor: string;
  markers: ModalMarkerSpec[];
  tooltip: TierType | null;
  setTooltip: (_v: TierType | null) => void;
  onLayout: (_e: LayoutChangeEvent) => void;
  starFill: StarFillControls;
}

interface ProgressFillProps {
  progressPercentage: number;
  progressBarColor: string;
}

const ProgressFill = ({ progressPercentage, progressBarColor }: ProgressFillProps) => (
  <View style={{ height: '100%', backgroundColor: '#eee', borderRadius: 6, overflow: 'hidden' }}>
    <View
      testID="modal-progress-fill"
      style={{
        height: '100%',
        width: `${progressPercentage}%`,
        backgroundColor: progressBarColor,
        borderRadius: 6,
      }}
    />
  </View>
);

const GoalProgressBar = ({
  progressPercentage,
  progressBarColor,
  markers,
  tooltip,
  setTooltip,
  onLayout,
  starFill,
}: GoalProgressBarProps) => {
  const { scale } = useResponsive();
  const starSize = spacing(2, scale);

  // Stretch markers open their tooltip on tap and fill-to-star on long press;
  // low/clear are draggable, so they wrap a plain View and forward their pan
  // handlers (whose gesture machine arbitrates long-press vs drag) instead.
  const resolveModalInteraction = (m: ModalMarkerSpec): MarkerInteraction =>
    m.tier === 'stretch'
      ? {
          Wrapper: TouchableOpacity,
          interactionProps: {
            onPressIn: () => setTooltip('stretch'),
            onPressOut: () => {
              setTooltip(null);
              starFill.release();
            },
            onLongPress: () => starFill.begin('stretch'),
            delayLongPress: STAR_LONG_PRESS_MS,
          },
        }
      : { Wrapper: View, interactionProps: { ...m.panHandlers } };

  return (
    <View style={{ marginVertical: 16 }} onLayout={onLayout}>
      <View style={{ height: MODAL_BAR_HEIGHT, position: 'relative' }}>
        <ProgressFill progressPercentage={progressPercentage} progressBarColor={progressBarColor} />
        <TierMarkerOverlay<ModalMarkerSpec>
          markers={markers}
          barHeight={MODAL_BAR_HEIGHT}
          starSize={starSize}
          tooltip={tooltip}
          setTooltip={setTooltip}
          markerTestIDPrefix="modal-marker"
          tooltipTestIDPrefix="modal-tooltip"
          renderTooltip={(m) => <Text style={tooltipTextStyle}>{formatGoalTooltip(m.goal)}</Text>}
          resolveInteraction={resolveModalInteraction}
        />
      </View>
    </View>
  );
};

// Layout constants for the log-date stepper.
const LOG_DATE_NOON_HOUR = 12;
const LOG_DATE_ICON_SIZE = 20;
const LOG_DATE_LABEL_FONT_SIZE = 14;
const LOG_DATE_LABEL_MIN_WIDTH = 116;
const LOG_DATE_DISABLED_OPACITY = 0.3;

const logDateStyles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: SPACING.sm,
  },
  label: {
    fontSize: LOG_DATE_LABEL_FONT_SIZE,
    fontWeight: '600',
    color: colors.text.primary,
    minWidth: LOG_DATE_LABEL_MIN_WIDTH,
    textAlign: 'center',
  },
  stepButton: {
    minWidth: touchTarget.minimum,
    minHeight: touchTarget.minimum,
    alignItems: 'center',
    justifyContent: 'center',
  },
  stepButtonDisabled: {
    opacity: LOG_DATE_DISABLED_OPACITY,
  },
});

/** Shift a date by whole calendar days, anchored at noon to dodge DST skew. */
const shiftLogDate = (date: Date, deltaDays: number): Date => {
  const next = new Date(date);
  next.setHours(LOG_DATE_NOON_HOUR, 0, 0, 0);
  next.setDate(next.getDate() + deltaDays);
  return next;
};

/** Human label for the log date: "Today", "Yesterday", or e.g. "Mon, Jan 5". */
const formatLogDateLabel = (date: Date, tz: string): string => {
  const key = dayKeyInTZ(date, tz);
  const todayKey = todayInUserTZ(tz);
  if (key === todayKey) return 'Today';
  if (key === addDaysInTZ(todayKey, -1, tz)) return 'Yesterday';
  return new Date(`${key}T12:00:00Z`).toLocaleDateString(undefined, {
    weekday: 'short',
    month: 'short',
    day: 'numeric',
  });
};

interface LogDateStepperProps {
  logDate: Date;
  setLogDate: (_v: Date) => void;
  tz: string;
}

/**
 * Day picker for the log section: step back to log a missed day, forward
 * to return toward today. The "next" arrow is disabled at today so the
 * user can never log a completion in the future.
 */
const LogDateStepper = ({ logDate, setLogDate, tz }: LogDateStepperProps) => {
  const atToday = dayKeyInTZ(logDate, tz) === todayInUserTZ(tz);
  return (
    <View style={logDateStyles.row} testID="log-date-stepper">
      <TouchableOpacity
        testID="log-date-prev"
        accessibilityRole="button"
        accessibilityLabel="Log an earlier day"
        onPress={() => setLogDate(shiftLogDate(logDate, -1))}
        style={logDateStyles.stepButton}
      >
        <ChevronLeft size={LOG_DATE_ICON_SIZE} color={colors.text.secondary} />
      </TouchableOpacity>
      <Text testID="log-date-label" style={logDateStyles.label}>
        {formatLogDateLabel(logDate, tz)}
      </Text>
      <TouchableOpacity
        testID="log-date-next"
        accessibilityRole="button"
        accessibilityLabel="Log a later day"
        accessibilityState={{ disabled: atToday }}
        disabled={atToday}
        onPress={() => setLogDate(shiftLogDate(logDate, 1))}
        style={[logDateStyles.stepButton, atToday && logDateStyles.stepButtonDisabled]}
      >
        <ChevronRight size={LOG_DATE_ICON_SIZE} color={colors.text.secondary} />
      </TouchableOpacity>
    </View>
  );
};

interface LogUnitSectionProps {
  logAmount: string;
  setLogAmount: (_v: string) => void;
  logOperation: LogOperation;
  cycleLogOperation: () => void;
  logDate: Date;
  setLogDate: (_v: Date) => void;
  tz: string;
  onLog: () => void;
}

type LogOperation = 'subtract' | 'add' | 'set';

const LOG_OPERATION_LABEL: Record<LogOperation, string> = {
  subtract: '−',
  add: '+',
  set: 'set',
};

const NEXT_LOG_OPERATION: Record<LogOperation, LogOperation> = {
  subtract: 'add',
  add: 'set',
  set: 'subtract',
};

const totalUnitsForDay = (habit: GoalModalProps['habit'], date: Date, tz: string): number => {
  const selectedDay = dayKeyInTZ(date, tz);
  const total = (habit?.completions ?? []).reduce(
    (sum, completion) =>
      completionDayKey(completion, tz) === selectedDay ? sum + completion.completed_units : sum,
    0,
  );
  return Math.max(0, total);
};

const qualifyLogAmount = (
  operation: LogOperation,
  magnitude: number,
  currentTotal: number,
): number => {
  if (operation === 'subtract') return -magnitude;
  if (operation === 'set') return magnitude - currentTotal;
  return magnitude;
};

const LogUnitSection = ({
  logAmount,
  setLogAmount,
  logOperation,
  cycleLogOperation,
  logDate,
  setLogDate,
  tz,
  onLog,
}: LogUnitSectionProps) => (
  <View style={styles.actionButtons} testID="goal-modal-log-unit-section">
    <LogDateStepper logDate={logDate} setLogDate={setLogDate} tz={tz} />
    <View style={styles.logUnitContainer}>
      <TouchableOpacity
        testID="goal-log-operation"
        accessibilityRole="button"
        accessibilityLabel={`Logging operation: ${logOperation}. Tap to change to ${NEXT_LOG_OPERATION[logOperation]}`}
        onPress={cycleLogOperation}
        style={styles.logUnitOperation}
      >
        <Text style={styles.logUnitOperationText}>{LOG_OPERATION_LABEL[logOperation]}</Text>
      </TouchableOpacity>
      <TextInput
        style={styles.logUnitInput}
        value={logAmount}
        onChangeText={setLogAmount}
        keyboardType="numeric"
        testID="goal-log-amount"
      />
      <Button label="Log Units" onPress={onLog} testID="goal-log-units" />
    </View>
  </View>
);

const TIER_ORDER = ['low', 'clear', 'stretch'] as const;

// Layout constants for the inline goal-target editor; design-token
// equivalents (`SPACING`, `colors`, `BORDER_RADIUS`) are reused where one exists.
const GOAL_INPUT_WIDTH = 64;
const GOAL_INPUT_VERTICAL_PADDING = 6;
const GOAL_ROW_VERTICAL_PADDING = 6;
const GOAL_INPUT_BORDER_RADIUS = 6;
const GOAL_UNIT_MIN_WIDTH = 80;
const GOAL_SECTION_TITLE_FONT_SIZE = 13;
const GOAL_LABEL_FONT_SIZE = 14;
const GOAL_INPUT_FONT_SIZE = 15;
const GOAL_UNIT_FONT_SIZE = 13;
const GOAL_SECTION_TITLE_LETTER_SPACING = 0.5;
const GOAL_FIELD_LABEL_FONT_SIZE = 12;
const GOAL_CHIP_VERTICAL_PADDING = 4;
const GOAL_CHIP_HORIZONTAL_PADDING = 10;
const GOAL_CHIP_BORDER_RADIUS = 14;
const GOAL_CHIP_FONT_SIZE = 12;
const GOAL_FREQ_INPUT_WIDTH = 56;
const GOAL_DISPLAY_VERTICAL_PADDING = 6;
const GOAL_DISPLAY_HORIZONTAL_PADDING = 10;
const GOAL_SAVE_BUTTON_VERTICAL_PADDING = 6;
const GOAL_SAVE_BUTTON_HORIZONTAL_PADDING = 12;
const GOAL_SAVE_BUTTON_FONT_SIZE = 13;

const goalEditorStyles = StyleSheet.create({
  container: {
    marginVertical: SPACING.md,
    paddingVertical: SPACING.sm,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: colors.border,
  },
  sectionTitle: {
    fontSize: GOAL_SECTION_TITLE_FONT_SIZE,
    fontWeight: '600',
    color: colors.text.secondary,
    textTransform: 'uppercase',
    letterSpacing: GOAL_SECTION_TITLE_LETTER_SPACING,
    marginBottom: SPACING.sm,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    paddingVertical: GOAL_ROW_VERTICAL_PADDING,
  },
  label: {
    flex: 1,
    fontSize: GOAL_LABEL_FONT_SIZE,
    fontWeight: '500',
  },
  /** Edit-mode field — recessed (sunken) bevel so it reads as "open for input". */
  input: {
    width: GOAL_INPUT_WIDTH,
    borderWidth: 1,
    borderTopColor: colors.bevel.edgeDark,
    borderLeftColor: colors.bevel.edgeDark,
    borderBottomColor: colors.bevel.edgeLight,
    borderRightColor: colors.bevel.edgeLight,
    borderRadius: GOAL_INPUT_BORDER_RADIUS,
    paddingVertical: GOAL_INPUT_VERTICAL_PADDING,
    paddingHorizontal: SPACING.sm,
    textAlign: 'center',
    fontSize: GOAL_INPUT_FONT_SIZE,
    marginHorizontal: SPACING.sm,
    backgroundColor: colors.bevel.recessedSurface,
  },
  /** Saved-state chip — convex (raised) so users read it as a tappable button, not a label. */
  display: {
    width: GOAL_INPUT_WIDTH,
    borderRadius: GOAL_INPUT_BORDER_RADIUS,
    paddingVertical: GOAL_DISPLAY_VERTICAL_PADDING,
    paddingHorizontal: GOAL_DISPLAY_HORIZONTAL_PADDING,
    backgroundColor: colors.background.card,
    borderWidth: 1,
    borderColor: colors.border,
    marginHorizontal: SPACING.sm,
    alignItems: 'center',
    justifyContent: 'center',
    ...shadows.small,
  },
  saveButton: {
    paddingVertical: GOAL_SAVE_BUTTON_VERTICAL_PADDING,
    paddingHorizontal: GOAL_SAVE_BUTTON_HORIZONTAL_PADDING,
    borderRadius: GOAL_INPUT_BORDER_RADIUS,
    marginRight: SPACING.sm,
    alignItems: 'center',
    justifyContent: 'center',
    ...shadows.small,
  },
  saveButtonText: {
    color: colors.text.light,
    fontWeight: '600',
    fontSize: GOAL_SAVE_BUTTON_FONT_SIZE,
  },
  frequencyDisplay: {
    width: GOAL_FREQ_INPUT_WIDTH,
    marginLeft: 0,
    marginRight: SPACING.sm,
  },
  displayText: {
    fontSize: GOAL_INPUT_FONT_SIZE,
    fontWeight: '600',
  },
  unit: {
    fontSize: GOAL_UNIT_FONT_SIZE,
    color: colors.text.secondary,
    minWidth: GOAL_UNIT_MIN_WIDTH,
    // Wrap "sessions a day" under itself at large text instead of running
    // into the card edge.
    flexShrink: 1,
  },
  fieldLabel: {
    fontSize: GOAL_FIELD_LABEL_FONT_SIZE,
    color: colors.text.secondary,
    marginRight: SPACING.sm,
    minWidth: GOAL_UNIT_MIN_WIDTH,
  },
  chipRow: {
    paddingVertical: SPACING.xs,
  },
  rowWrap: {
    flexWrap: 'wrap',
  },
  /**
   * A timer-fed habit's rows hold only two chips, so they wrap onto a second
   * line rather than scroll a whole chip out of sight at large text (#3154).
   */
  chipWrap: {
    // Basis = the chips on one line: if that does not fit beside the label,
    // the row wraps it to a line of its own, where it may wrap again.
    flexGrow: 1,
    flexShrink: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    rowGap: SPACING.xs,
    paddingVertical: SPACING.xs,
  },
  // Trailing gap so the last chip clears the modal border with breathing room
  // instead of terminating in a hard flush cut that reads as broken layout.
  chipRowContent: {
    paddingRight: SPACING.md,
  },
  chip: {
    paddingVertical: GOAL_CHIP_VERTICAL_PADDING,
    paddingHorizontal: GOAL_CHIP_HORIZONTAL_PADDING,
    borderRadius: GOAL_CHIP_BORDER_RADIUS,
    borderWidth: 1,
    borderColor: colors.border,
    marginRight: SPACING.xs,
    backgroundColor: 'transparent',
  },
  timerTouchTarget: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    justifyContent: 'center',
  },
  chipSelected: {
    backgroundColor: colors.tier.clear,
    borderColor: colors.tier.clear,
  },
  chipText: {
    fontSize: GOAL_CHIP_FONT_SIZE,
    color: colors.text.secondary,
  },
  chipTextSelected: {
    color: colors.text.light,
    fontWeight: '600',
  },
  freqInput: {
    width: GOAL_FREQ_INPUT_WIDTH,
    borderWidth: 1,
    borderTopColor: colors.bevel.edgeDark,
    borderLeftColor: colors.bevel.edgeDark,
    borderBottomColor: colors.bevel.edgeLight,
    borderRightColor: colors.bevel.edgeLight,
    borderRadius: GOAL_INPUT_BORDER_RADIUS,
    paddingVertical: GOAL_INPUT_VERTICAL_PADDING,
    paddingHorizontal: SPACING.sm,
    textAlign: 'center',
    fontSize: GOAL_INPUT_FONT_SIZE,
    marginRight: SPACING.sm,
    backgroundColor: colors.bevel.recessedSurface,
  },
  multiplier: {
    marginRight: SPACING.sm,
    color: colors.text.secondary,
    fontSize: GOAL_INPUT_FONT_SIZE,
  },
  timerNote: {
    ...editorialType.note,
    color: colors.text.secondary,
    paddingTop: SPACING.xs,
  },
});

const timerTouchStyle = (timerOnly: boolean) =>
  timerOnly ? goalEditorStyles.timerTouchTarget : undefined;

const GoalValueSave = ({
  testID,
  label,
  onPress,
  color,
  timerOnly,
}: {
  testID: string;
  label: string;
  onPress: () => void;
  color: string;
  timerOnly: boolean;
}) => (
  <TouchableOpacity
    testID={testID}
    accessibilityRole="button"
    accessibilityLabel={label}
    onPress={onPress}
    style={[goalEditorStyles.saveButton, timerTouchStyle(timerOnly), { backgroundColor: color }]}
  >
    <Text style={goalEditorStyles.saveButtonText}>Save</Text>
  </TouchableOpacity>
);

interface GoalTargetRowProps {
  timerOnly?: boolean;
  goal: Goal;
  onCommit: (_target: number) => void;
}

/**
 * Editing-state machine for a single tier goal's target value.
 *
 * ``submittedRef`` is the gate that collapses the Save-button-press →
 * TextInput-blur double event into one ``onCommit``: ``setEditing(false)``
 * is asynchronous so it can't guard the second call; the ref is set
 * synchronously and reset on each ``startEdit``.
 */
const useNumericDraft = (
  value: number,
  onCommit: (_value: number) => void,
  isValid: (_value: number) => boolean = Number.isFinite,
) => {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(String(value));
  const submittedRef = useRef(false);
  // Skip sync mid-edit so out-of-band updates don't clobber in-flight typing.
  useEffect(() => {
    if (!editing) setDraft(String(value));
  }, [value, editing]);

  const startEdit = () => {
    submittedRef.current = false;
    setEditing(true);
  };

  const trySave = () => {
    if (submittedRef.current) return;
    submittedRef.current = true;
    setEditing(false);
    const trimmedDraft = draft.trim();
    const parsed = trimmedDraft === '' ? Number.NaN : Number(trimmedDraft);
    if (!isValid(parsed) || parsed === value) {
      setDraft(String(value));
      return;
    }
    onCommit(parsed);
  };

  return { editing, draft, setDraft, startEdit, trySave };
};

/**
 * Click-to-edit target row. Two visual states convey the affordance:
 *   - **convex chip** (saved): a raised, card-surface button — tap to edit.
 *   - **recessed input + Save button** (editing): sunken field next to a
 *     filled tier-colored Save button — tap Save (or press Return / blur)
 *     to commit.
 */
const GoalTargetRow = ({ goal, onCommit, timerOnly = false }: GoalTargetRowProps) => {
  const { editing, draft, setDraft, startEdit, trySave } = useNumericDraft(goal.target, onCommit);
  const tierLabel = TIER_LABELS[goal.tier] ?? goal.tier;
  const tierColor = getTierColor(goal.tier);

  return (
    <View
      style={goalEditorStyles.row}
      accessibilityLabel={`${tierLabel} · ${describeCadence(goal)}`}
    >
      <Text style={[goalEditorStyles.label, { color: tierColor }]}>{tierLabel}</Text>
      {editing ? (
        <>
          <TextInput
            testID={`goal-target-input-${goal.tier}`}
            style={[goalEditorStyles.input, timerTouchStyle(timerOnly)]}
            value={draft}
            onChangeText={setDraft}
            // Both events back the same commit so return-key, blur, and
            // explicit Save-button taps each save reliably; the hook's
            // ``submittedRef`` collapses duplicate fires into one commit.
            onEndEditing={trySave}
            onSubmitEditing={trySave}
            autoFocus
            keyboardType="numeric"
            returnKeyType="done"
          />
          <GoalValueSave
            testID={`goal-target-save-${goal.tier}`}
            label={`Save ${tierLabel} target`}
            onPress={trySave}
            color={tierColor}
            timerOnly={timerOnly}
          />
        </>
      ) : (
        <TouchableOpacity
          testID={`goal-target-display-${goal.tier}`}
          accessibilityRole="button"
          accessibilityLabel={`Edit ${tierLabel} target, currently ${goal.target}`}
          onPress={startEdit}
          style={[goalEditorStyles.display, timerTouchStyle(timerOnly)]}
        >
          <Text style={[goalEditorStyles.displayText, { color: tierColor }]}>{goal.target}</Text>
        </TouchableOpacity>
      )}
      <Text style={goalEditorStyles.unit}>{cadenceAfterTarget(goal)}</Text>
    </View>
  );
};

interface UnitChipRowProps {
  timerOnly?: boolean;
  options: readonly string[];
  selected: string;
  testID: string;
  onSelect: (_value: string) => void;
}

const formatUnitLabel = (value: string): string => value.replace(/_/g, ' ');

interface ChipScrollRowProps {
  testID: string;
  children: React.ReactNode;
}

/**
 * Horizontal scroller shared by every editor chip row (Type / Unit / Every).
 * The visible scroll indicator plus trailing content padding are the scroll
 * *affordance*: a half-clipped pill flush against the modal border reads as
 * broken layout, so the row must advertise that more options lie off-screen
 * — done in the Candle & Ink language without a native picker or gradient
 * dependency.
 */
const ChipScrollRow = ({ testID, children }: ChipScrollRowProps) => (
  <ScrollView
    horizontal
    showsHorizontalScrollIndicator
    style={goalEditorStyles.chipRow}
    contentContainerStyle={goalEditorStyles.chipRowContent}
    testID={testID}
  >
    {children}
  </ScrollView>
);

/**
 * Horizontal chip selector used for ``target_unit`` and ``frequency_unit``.
 * A chip set fits the existing modal aesthetic without pulling in
 * ``@react-native-picker/picker``, and lets the user see all options in
 * one swipe rather than a modal-on-top-of-modal native picker.
 *
 * Each chip is exposed to assistive tech as a radio button — selection is
 * mutually exclusive within a row, so ``role="radio"`` + ``checked`` is the
 * accurate semantic, not a generic button toggle. The accessible name is
 * pinned to the formatted label so VoiceOver / TalkBack announce e.g.
 * "per day" rather than reading the raw "per_day" backend token.
 */
/** The few chips of a timer-fed row wrap; the long list keeps its scroller. */
const ChipRowFrame = ({ wrap, testID, children }: ChipScrollRowProps & { wrap: boolean }) =>
  wrap ? (
    <View testID={testID} style={goalEditorStyles.chipWrap}>
      {children}
    </View>
  ) : (
    <ChipScrollRow testID={testID}>{children}</ChipScrollRow>
  );

const UnitChipRow = ({
  options,
  selected,
  testID,
  onSelect,
  timerOnly = false,
}: UnitChipRowProps) => (
  <ChipRowFrame wrap={timerOnly} testID={testID}>
    {options.map((opt) => {
      const isSelected = opt === selected;
      const label = formatUnitLabel(opt);
      return (
        <TouchableOpacity
          key={opt}
          testID={`${testID}-${opt}`}
          onPress={() => onSelect(opt)}
          style={[
            goalEditorStyles.chip,
            timerTouchStyle(timerOnly),
            isSelected && goalEditorStyles.chipSelected,
          ]}
          accessibilityRole="radio"
          accessibilityLabel={label}
          accessibilityState={{ checked: isSelected }}
        >
          <Text
            style={[goalEditorStyles.chipText, isSelected && goalEditorStyles.chipTextSelected]}
          >
            {label}
          </Text>
        </TouchableOpacity>
      );
    })}
  </ChipRowFrame>
);

/**
 * Tier goals are constructed from the same fixed `TIER_ORDER` (`low`,
 * `clear`, `stretch`) at habit creation, so the array always has at
 * least one element. Encoding the non-empty contract in the type lets
 * `goals[0]` resolve as `Goal` (no `!` assertion) and keeps callers
 * honest if they ever try to pass `[]`.
 */
type NonEmptyGoals = [Goal, ...Goal[]];

interface GoalUnitEditorProps {
  timerOnly?: boolean;
  /** Explain under the rows that the timer does the logging (#3154). */
  showTimerNote?: boolean;
  /**
   * All tier goals belonging to the habit. Any one is a valid display
   * reference (units are normalized across tiers via ``normalizeGoalUnits``),
   * but every commit fans out a PUT for each goal so the backend rows
   * stay in lockstep with the client's normalized state.
   */
  goals: NonEmptyGoals;
  habitId: number;
  onUpdateGoalUnits: GoalModalProps['onUpdateGoalUnits'];
}

interface FrequencyInputProps {
  timerOnly?: boolean;
  editing: boolean;
  draft: string;
  setDraft: (_v: string) => void;
  startEdit: () => void;
  trySave: () => void;
}

const FrequencyInput = ({
  editing,
  draft,
  setDraft,
  startEdit,
  trySave,
  timerOnly = false,
}: FrequencyInputProps) =>
  editing ? (
    <>
      <TextInput
        testID="goal-frequency-input"
        style={[goalEditorStyles.freqInput, timerTouchStyle(timerOnly)]}
        value={draft}
        onChangeText={setDraft}
        onBlur={trySave}
        onEndEditing={trySave}
        onSubmitEditing={trySave}
        autoFocus
        keyboardType="numeric"
        returnKeyType="done"
      />
      <GoalValueSave
        testID="goal-frequency-save"
        label="Save cadence"
        onPress={trySave}
        color={colors.tier.clear}
        timerOnly={timerOnly}
      />
    </>
  ) : (
    <TouchableOpacity
      testID="goal-frequency-display"
      accessibilityRole="button"
      accessibilityLabel={`Edit cadence, currently ${draft}`}
      onPress={startEdit}
      style={[
        goalEditorStyles.display,
        goalEditorStyles.frequencyDisplay,
        timerTouchStyle(timerOnly),
      ]}
    >
      <Text style={goalEditorStyles.displayText}>{draft}</Text>
    </TouchableOpacity>
  );

/** The unit and cadence chips the editor offers: every one, or a timer's two (#3154). */
const unitEditorOptions = (reference: Goal, timerOnly: boolean) =>
  timerOnly
    ? {
        unitOptions: timerFedOptions(
          TARGET_UNITS,
          LINKED_HABIT_TARGET_UNITS,
          reference.target_unit,
        ),
        frequencyUnitOptions: timerFedOptions(
          FREQUENCY_UNITS,
          LINKED_HABIT_FREQUENCY_UNITS,
          reference.frequency_unit,
        ),
      }
    : { unitOptions: TARGET_UNITS, frequencyUnitOptions: FREQUENCY_UNITS };

const TimerNote = () => (
  <Text testID="goal-timer-note" style={goalEditorStyles.timerNote}>
    {LINKED_HABIT_UNITS_NOTE}
  </Text>
);

/**
 * Edits ``target_unit`` / ``frequency`` / ``frequency_unit`` for a habit's
 * goals. The fields are shared across tiers, so the editor surfaces them
 * once and commits through ``onUpdateGoalUnits`` — a single atomic batch
 * update that moves every tier together (#289).
 */
const GoalUnitEditor = ({
  goals,
  habitId,
  onUpdateGoalUnits,
  timerOnly = false,
  showTimerNote = false,
}: GoalUnitEditorProps) => {
  const reference = goals[0];
  const { unitOptions, frequencyUnitOptions } = unitEditorOptions(reference, timerOnly);

  // Issue #289: ONE consolidated call — the backend updates every tier
  // inside a single transaction, so a failure can never strand tiers on
  // mismatched units the way the old per-tier fan-out could.
  const commit = (changes: Partial<Pick<Goal, 'target_unit' | 'frequency' | 'frequency_unit'>>) => {
    onUpdateGoalUnits(habitId, changes);
  };

  const frequencyDraft = useNumericDraft(
    reference.frequency,
    (frequency) => commit({ frequency }),
    (frequency) => Number.isFinite(frequency) && frequency > 0,
  );

  return (
    <View testID="goal-unit-editor">
      <View style={[goalEditorStyles.row, timerOnly && goalEditorStyles.rowWrap]}>
        <Text style={goalEditorStyles.fieldLabel}>Unit</Text>
        <UnitChipRow
          timerOnly={timerOnly}
          options={unitOptions}
          selected={reference.target_unit}
          testID="goal-target-unit"
          onSelect={(value) => commit({ target_unit: value })}
        />
      </View>
      <View style={[goalEditorStyles.row, timerOnly && goalEditorStyles.rowWrap]}>
        <Text style={goalEditorStyles.fieldLabel}>How often</Text>
        <FrequencyInput {...frequencyDraft} timerOnly={timerOnly} />
        <Text testID="goal-frequency-multiplier" style={goalEditorStyles.multiplier}>
          ×
        </Text>
        <UnitChipRow
          timerOnly={timerOnly}
          options={frequencyUnitOptions}
          selected={reference.frequency_unit}
          testID="goal-frequency-unit"
          onSelect={(value) => commit({ frequency_unit: value })}
        />
      </View>
      {timerOnly && showTimerNote ? <TimerNote /> : null}
    </View>
  );
};

const DIRECTION_OPTIONS = [
  { value: true, label: 'Add up', testID: 'goal-direction-additive' },
  { value: false, label: 'Cut back', testID: 'goal-direction-subtractive' },
] as const;

interface GoalDirectionRowProps {
  isAdditive: boolean;
  onChange: (_v: boolean) => void;
}

const GoalDirectionRow = ({ isAdditive, onChange }: GoalDirectionRowProps) => (
  <View style={goalEditorStyles.row} testID="goal-direction-row">
    <Text style={goalEditorStyles.fieldLabel}>Type</Text>
    <ChipScrollRow testID="goal-direction-chips">
      {DIRECTION_OPTIONS.map((opt) => {
        const selected = opt.value === isAdditive;
        return (
          <TouchableOpacity
            key={opt.label}
            testID={opt.testID}
            onPress={() => onChange(opt.value)}
            style={[goalEditorStyles.chip, selected && goalEditorStyles.chipSelected]}
            accessibilityRole="radio"
            accessibilityLabel={opt.label}
            accessibilityState={{ checked: selected }}
          >
            <Text
              style={[goalEditorStyles.chipText, selected && goalEditorStyles.chipTextSelected]}
            >
              {opt.label}
            </Text>
          </TouchableOpacity>
        );
      })}
    </ChipScrollRow>
  </View>
);

// Emit PUTs in ascending new-target order so each normalizeGoalTiers clamp is a no-op.
const buildDirectionChangePayloads = (goals: readonly Goal[], newIsAdditive: boolean): Goal[] => {
  const ascendingTargets = goals.map((g) => g.target).sort((a, b) => a - b);
  const tiersByAscendingNewTarget = newIsAdditive
    ? (['low', 'clear', 'stretch'] as const)
    : (['stretch', 'clear', 'low'] as const);
  return tiersByAscendingNewTarget
    .map((tier, i) => {
      const goal = goals.find((g) => g.tier === tier);
      if (!goal) return null;
      return { ...goal, is_additive: newIsAdditive, target: ascendingTargets[i]! };
    })
    .filter((g): g is Goal => g !== null);
};

interface GoalTargetEditorProps {
  /** Timer linking can measure only additive minutes or complete sessions. */
  timerOnly?: boolean;
  /** Say, under the units, that the timer logs this habit (#3154). */
  showTimerNote?: boolean;
  habit: NonNullable<GoalModalProps['habit']>;
  onUpdateGoal: GoalModalProps['onUpdateGoal'];
  onUpdateGoalUnits: GoalModalProps['onUpdateGoalUnits'];
}

/**
 * Inline goal-target editor surfaced in the GoalModal so mobile users have a
 * discoverable way to change a goal's numeric target. The pre-existing marker
 * drag is kept (desktop-friendly), but the marker hit area is 12px and never
 * triggered reliably under thumb input — closing the "no way to edit habit
 * goals on mobile" gap.
 */
export const GoalTargetEditor = ({
  habit,
  onUpdateGoal,
  onUpdateGoalUnits,
  timerOnly = false,
  showTimerNote = false,
}: GoalTargetEditorProps) => {
  // ``== null`` (not ``!habit.id``) so a hypothetical future habit with id 0
  // still surfaces the editor — falsy-zero is a real concern even if the
  // current backend autoincrements from 1.
  if (habit.id == null) return null;
  const habitId = habit.id;
  const orderedGoals = TIER_ORDER.map((tier) => habit.goals.find((g) => g.tier === tier)).filter(
    (g): g is Goal => g !== undefined,
  );
  const [head, ...tail] = orderedGoals;
  if (head === undefined) return null;
  const nonEmptyGoals: NonEmptyGoals = [head, ...tail];

  const handleDirectionChange = (newIsAdditive: boolean) => {
    if (nonEmptyGoals.every((g) => g.is_additive === newIsAdditive)) return;
    for (const payload of buildDirectionChangePayloads(nonEmptyGoals, newIsAdditive)) {
      onUpdateGoal(habitId, payload);
    }
  };

  return (
    <View style={goalEditorStyles.container} testID="goal-target-editor">
      <Text style={goalEditorStyles.sectionTitle}>Goals</Text>
      {timerOnly ? null : (
        <GoalDirectionRow isAdditive={head.is_additive} onChange={handleDirectionChange} />
      )}
      {nonEmptyGoals.map((goal) => (
        <GoalTargetRow
          key={goal.id ?? goal.tier}
          timerOnly={timerOnly}
          goal={goal}
          onCommit={(target) => onUpdateGoal(habitId, { ...goal, target })}
        />
      ))}
      <GoalUnitEditor
        goals={nonEmptyGoals}
        timerOnly={timerOnly}
        showTimerNote={showTimerNote}
        habitId={habitId}
        onUpdateGoalUnits={onUpdateGoalUnits}
      />
    </View>
  );
};

const useGoalGroup = (habit: GoalModalProps['habit']) => {
  const [goalGroup, setGoalGroup] = useState<ApiGoalGroup | null>(null);
  useEffect(() => {
    const groupId = habit?.goals.find((g) => g.goal_group_id)?.goal_group_id;
    if (groupId) {
      goalGroupsApi
        .get(groupId)
        .then(setGoalGroup)
        .catch(() => setGoalGroup(null));
    } else {
      setGoalGroup(null);
    }
  }, [habit]);
  return goalGroup;
};

interface PendingGoalEdit {
  tier: 'low' | 'clear';
  goal: Goal;
  newTarget: number;
  title: string;
  message: string;
}

/**
 * Build the pending goal-edit confirmation for a marker drop, or ``null``
 * when the drop cannot express a target: a missing tier, an id-less habit, a
 * degenerate goal set, or a subtractive low marker, which the bar pins at 0%
 * by construction. Rendered via ``ConfirmDialog`` rather than ``Alert.alert``
 * because the latter is a no-op on React Native Web mobile (#786).
 */
const buildPendingGoalEdit = (
  tier: DraggableTier,
  percent: number,
  tiers: ReturnType<typeof useGoalTiers>,
  habitId: number | undefined,
): PendingGoalEdit | null => {
  const { lowGoal, clearGoal, stretchGoal } = tiers;
  if (habitId == null || !lowGoal || !clearGoal || !stretchGoal) return null;
  const newTarget = targetForMarkerPercent(
    percent,
    tier,
    lowGoal,
    clearGoal,
    stretchGoal,
    tiers.periodProgress,
  );
  if (newTarget === null) return null;
  const goal = tier === 'low' ? lowGoal : clearGoal;
  const tierLabel = TIER_LABELS[tier];
  return {
    tier,
    goal,
    newTarget,
    title: `Edit ${tierLabel.split(' ')[0]} Goal`,
    message: `Set ${tierLabel} to ${describeCadence(goal, newTarget)}?`,
  };
};

function useGoalTiers(habit: GoalModalProps['habit'], tz: string) {
  const lowGoal = habit?.goals.find((g) => g.tier === 'low');
  const clearGoal = habit?.goals.find((g) => g.tier === 'clear');
  const stretchGoal = habit?.goals.find((g) => g.tier === 'stretch');
  const periodProgress =
    habit && stretchGoal ? unitsInCurrentPeriod(habit, stretchGoal, tz) : undefined;
  const markers = getMarkerPositions(lowGoal, clearGoal, stretchGoal, periodProgress);
  return { lowGoal, clearGoal, stretchGoal, periodProgress, markers };
}

/**
 * The two marker pan responders, built once per mount. `useRef(create(...))`
 * would evaluate its argument on every render and discard the result, so the
 * lazy `??=` is what actually keeps one responder — and one gesture machine —
 * per marker; recreating either would tear down an in-flight hold.
 */
function useMarkerPanResponders(port: React.MutableRefObject<MarkerDragPort>) {
  const lowPan = useRef<PanResponderInstance | null>(null);
  const clearPan = useRef<PanResponderInstance | null>(null);
  lowPan.current ??= createMarkerPanResponder('low', port);
  clearPan.current ??= createMarkerPanResponder('clear', port);
  return { lowPan: lowPan.current, clearPan: clearPan.current };
}

function useGoalConfirm(
  tiers: ReturnType<typeof useGoalTiers>,
  habitId: number | undefined,
  setLowMarker: (_v: number) => void,
  setClearMarker: (_v: number) => void,
  onUpdateGoal: GoalModalProps['onUpdateGoal'],
) {
  const [pending, setPending] = useState<PendingGoalEdit | null>(null);
  const onConfirm = (tier: DraggableTier, percent: number) => {
    const edit = buildPendingGoalEdit(tier, percent, tiers, habitId);
    // A drop the goal set cannot express leaves the star parked nowhere, so
    // put it back rather than ending the gesture in silence.
    if (edit) setPending(edit);
    else if (tier === 'low') setLowMarker(tiers.markers.low);
    else setClearMarker(tiers.markers.clear);
  };
  const cancelPending = () => {
    if (pending?.tier === 'low') setLowMarker(tiers.markers.low);
    else if (pending?.tier === 'clear') setClearMarker(tiers.markers.clear);
    setPending(null);
  };
  const applyPending = () => {
    if (pending && habitId != null)
      onUpdateGoal(habitId, { ...pending.goal, target: pending.newTarget });
    setPending(null);
  };
  return { onConfirm, pending, cancelPending, applyPending };
}

/**
 * The live port the once-built responders read through, re-pointed at each render.
 *
 * `useRef(build())` would evaluate `build` on every render and discard the result,
 * so the lazy `??=` mirrors {@link useMarkerPanResponders}: one object built at
 * mount. The port is read only from gesture callbacks — user-input driven, so
 * always after a commit has flushed passive effects — which is why a
 * dependency-free effect plus the initialiser cover every moment a gesture can
 * begin. This is the same guarantee `starFillRef` already relies on.
 */
const useMarkerDragPort = (build: () => MarkerDragPort): React.MutableRefObject<MarkerDragPort> => {
  const port = useRef<MarkerDragPort | null>(null);
  port.current ??= build();
  useEffect(() => {
    port.current = build();
  });
  // The `??=` above populates it before any consumer can read it; the nullable
  // ref type exists only to express "not built yet" for that one statement.
  return port as React.MutableRefObject<MarkerDragPort>;
};

const useGoalBarWidth = () => {
  const barWidth = useRef(0);
  const handleBarLayout = (e: LayoutChangeEvent) => {
    barWidth.current = e.nativeEvent.layout.width;
  };
  return { barWidth, handleBarLayout };
};

const useGoalMarkers = (
  habit: GoalModalProps['habit'],
  onUpdateGoal: GoalModalProps['onUpdateGoal'],
  starFill: React.MutableRefObject<StarFillControls>,
  tz: string,
) => {
  const { barWidth, handleBarLayout } = useGoalBarWidth();
  const [lowMarker, setLowMarker] = useState(0);
  const [clearMarker, setClearMarker] = useState(0);
  const [tooltip, setTooltip] = useState<null | 'low' | 'clear' | 'stretch'>(null);
  const tiers = useGoalTiers(habit, tz);

  useEffect(() => {
    setLowMarker(tiers.markers.low);
    setClearMarker(tiers.markers.clear);
  }, [tiers.markers.low, tiers.markers.clear]);

  const { onConfirm, pending, cancelPending, applyPending } = useGoalConfirm(
    tiers,
    habit?.id,
    setLowMarker,
    setClearMarker,
    onUpdateGoal,
  );
  const port = useMarkerDragPort(() => ({
    barWidth,
    starFill,
    percent: { low: lowMarker, clear: clearMarker },
    canonical: { low: tiers.markers.low, clear: tiers.markers.clear },
    stretchPercent: tiers.markers.stretch,
    setPercent: (tier, pct) => (tier === 'low' ? setLowMarker(pct) : setClearMarker(pct)),
    setTooltip,
    confirm: onConfirm,
  }));
  const { lowPan, clearPan } = useMarkerPanResponders(port);

  return {
    ...tiers,
    lowMarker,
    clearMarker,
    stretchMarker: tiers.markers.stretch,
    tooltip,
    setTooltip,
    lowPan,
    clearPan,
    handleBarLayout,
    pendingGoalEdit: pending,
    cancelGoalEdit: cancelPending,
    applyGoalEdit: applyPending,
  };
};

const EDIT_TOGGLE_ICON_SIZE = 22;

interface EditToggleButtonProps {
  isEditing: boolean;
  onToggle: () => void;
}

const EditToggleButton = ({ isEditing, onToggle }: EditToggleButtonProps) => (
  <TouchableOpacity
    testID="goal-modal-edit-toggle"
    accessibilityRole="button"
    accessibilityLabel={isEditing ? 'Save and close edit mode' : 'Edit habit goals'}
    accessibilityState={{ expanded: isEditing }}
    onPress={onToggle}
    style={editToggleStyles.button}
  >
    {isEditing ? (
      <Check size={EDIT_TOGGLE_ICON_SIZE} color={colors.text.secondary} />
    ) : (
      <Pencil size={EDIT_TOGGLE_ICON_SIZE} color={colors.text.secondary} />
    )}
  </TouchableOpacity>
);

interface GoalModalHeaderProps {
  habit: NonNullable<GoalModalProps['habit']>;
  goalGroup: ApiGoalGroup | null;
  showEmojiSelector: boolean;
  setShowEmojiSelector: (_v: boolean) => void;
  onClose: () => void;
  onUpdateHabit: GoalModalProps['onUpdateHabit'];
  isEditing: boolean;
  onToggleEdit: () => void;
}

const GoalModalHeader = ({
  habit,
  goalGroup,
  showEmojiSelector,
  setShowEmojiSelector,
  onClose,
  onUpdateHabit,
  isEditing,
  onToggleEdit,
}: GoalModalHeaderProps) => (
  <>
    <ModalHeader title={habit.name} onClose={onClose} closeLabel={GOAL_CLOSE_LABEL}>
      <EditToggleButton isEditing={isEditing} onToggle={onToggleEdit} />
      <TouchableOpacity
        testID="goal-modal-icon-button"
        accessibilityRole="button"
        accessibilityLabel="Change habit icon"
        onPress={() => setShowEmojiSelector(true)}
      >
        <Text style={styles.iconLarge}>{habit.icon}</Text>
      </TouchableOpacity>
    </ModalHeader>
    {goalGroup && (
      <View testID="goal-group-badge" style={goalGroupBadgeStyles.container}>
        {goalGroup.icon == null ? (
          <Folder
            {...decorativeHidden()}
            color={goalGroupBadgeStyles.text.color}
            size={goalGroupBadgeStyles.text.fontSize}
          />
        ) : null}
        <Text style={goalGroupBadgeStyles.text}>
          {goalGroup.icon == null ? goalGroup.name : `${goalGroup.icon} ${goalGroup.name}`}
        </Text>
      </View>
    )}
    <HabitEmojiPicker
      visible={showEmojiSelector}
      onSelect={(emoji) => {
        onUpdateHabit({ ...habit, icon: emoji });
        setShowEmojiSelector(false);
      }}
      onClose={() => setShowEmojiSelector(false)}
    />
  </>
);

interface GoalModalBodyProps {
  habit: NonNullable<GoalModalProps['habit']>;
  onClose: () => void;
  onUpdateGoal: GoalModalProps['onUpdateGoal'];
  onUpdateGoalUnits: GoalModalProps['onUpdateGoalUnits'];
  onLogUnit: GoalModalProps['onLogUnit'];
  onUpdateHabit: GoalModalProps['onUpdateHabit'];
}

// Reuse the canonical, zero-guarded helper the habit tile uses so the modal
// bar can never diverge into a NaN width. The stretch goal stands in for
// `currentGoal`: its `is_additive` flag selects the same branch the old copy
// did, and the helper re-derives the stretch/low tiers from the habit. A
// goal-less habit (synthetic onboarding state) has no bar to fill, so 0%.
const modalProgressPercentage = (
  habit: NonNullable<GoalModalProps['habit']>,
  m: ReturnType<typeof useGoalMarkers>,
  tz: string,
): number => {
  const currentGoal = m.stretchGoal ?? m.lowGoal ?? habit.goals[0];
  return currentGoal ? getProgressPercentage(habit, currentGoal, tz) : 0;
};

const buildProgressBarProps = (
  habit: NonNullable<GoalModalProps['habit']>,
  m: ReturnType<typeof useGoalMarkers>,
  tz: string,
  fill: StarFill,
): GoalProgressBarProps => {
  // ``met`` is only computed when the goal exists — an absent tier has nothing to achieve.
  const markers: ModalMarkerSpec[] = [
    {
      tier: 'low',
      goal: m.lowGoal,
      position: m.lowMarker,
      zIndex: 1,
      met: m.lowGoal ? isGoalAchieved(m.lowGoal, habit, tz) : false,
      visible: !!m.lowGoal,
      panHandlers: m.lowPan.panHandlers,
    },
    {
      tier: 'clear',
      goal: m.clearGoal,
      position: m.clearMarker,
      zIndex: 2,
      met: m.clearGoal ? isGoalAchieved(m.clearGoal, habit, tz) : false,
      visible: !!m.clearGoal,
      panHandlers: m.clearPan.panHandlers,
    },
    {
      tier: 'stretch',
      goal: m.stretchGoal,
      position: m.stretchMarker,
      zIndex: 3,
      met: m.stretchGoal ? isGoalAchieved(m.stretchGoal, habit, tz) : false,
      visible: !!m.stretchGoal,
    },
  ];

  return {
    // While a fill or revert is running the animated frame wins; otherwise
    // the bar renders the canonical prop-derived percent.
    progressPercentage: fill.displayPercent ?? modalProgressPercentage(habit, m, tz),
    progressBarColor: getProgressBarColor(habit, tz),
    markers,
    tooltip: m.tooltip,
    setTooltip: m.setTooltip,
    onLayout: m.handleBarLayout,
    starFill: fill,
  };
};

/** Amount + date draft state for the Log Units control. */
const useLogState = (
  habit: NonNullable<GoalModalProps['habit']>,
  onLogUnit: GoalModalProps['onLogUnit'],
  tz: string,
): LogUnitSectionProps => {
  const [logAmount, setLogAmount] = useState('1');
  const [logOperation, setLogOperation] = useState<LogOperation>('add');
  const [logDate, setLogDate] = useState<Date>(() => new Date());

  const cycleLogOperation = () => setLogOperation((current) => NEXT_LOG_OPERATION[current]);

  const handleLogUnit = () => {
    if (habit.id == null) return;
    const normalized = logAmount.trim().replace(/^[−‐‑‒–—]/, '-');
    const parsed = normalized === '' ? Number.NaN : Number(normalized);
    const magnitude = Number.isFinite(parsed) ? Math.abs(parsed) : 1;
    const amount = qualifyLogAmount(logOperation, magnitude, totalUnitsForDay(habit, logDate, tz));
    onLogUnit(habit.id, amount, logDate);
    setLogAmount('1');
    setLogOperation('add');
    setLogDate(new Date());
  };

  return {
    logAmount,
    setLogAmount,
    logOperation,
    cycleLogOperation,
    logDate,
    setLogDate,
    tz,
    onLog: handleLogUnit,
  };
};

const GoalEditConfirmDialog = ({
  m,
}: {
  m: ReturnType<typeof useGoalMarkers>;
}): React.JSX.Element => (
  <ConfirmDialog
    visible={!!m.pendingGoalEdit}
    title={m.pendingGoalEdit?.title ?? ''}
    message={m.pendingGoalEdit?.message}
    confirmLabel="Yes"
    cancelLabel="No"
    testID="goal-edit-confirm"
    confirmTestID="goal-edit-confirm-button"
    cancelTestID="goal-edit-cancel"
    onCancel={m.cancelGoalEdit}
    onConfirm={m.applyGoalEdit}
  />
);

/**
 * Bind the marker layer to the star-fill animation. The pan responders are
 * created once, so they reach the star-fill hook through a ref that is
 * re-pointed at the current instance after every render.
 */
const useMarkersWithStarFill = (
  habit: NonNullable<GoalModalProps['habit']>,
  onUpdateGoal: GoalModalProps['onUpdateGoal'],
  onLogUnit: GoalModalProps['onLogUnit'],
  tz: string,
) => {
  const starFillRef = useRef<StarFillControls>({ begin: () => {}, release: () => {} });
  const m = useGoalMarkers(habit, onUpdateGoal, starFillRef, tz);
  const fill = useStarFill({
    habit,
    tz,
    progressPercent: modalProgressPercentage(habit, m, tz),
    onLogUnit,
  });
  useEffect(() => {
    starFillRef.current = fill;
  });
  return { m, fill };
};

/**
 * The pencil-revealed goal editor. A habit the journal or a practice logs to is
 * fed by the timer, so its editor speaks only minutes or sessions (#3154); the
 * links are read when the editor opens. The region scrolls inside the card's
 * 80% cap rather than pushing the log row out of it on a short phone or at
 * large text.
 */
const GoalEditRegion = ({
  habit,
  onUpdateGoal,
  onUpdateGoalUnits,
}: Pick<GoalModalBodyProps, 'habit' | 'onUpdateGoal' | 'onUpdateGoalUnits'>) => {
  const linkedHabitIds = useLinkedHabitIds();
  const timerFed = habit.id != null && linkedHabitIds.has(habit.id);
  return (
    <ScrollView testID="goal-modal-edit-region" style={editRegionStyles.region}>
      <GoalTargetEditor
        habit={habit}
        timerOnly={timerFed}
        showTimerNote
        onUpdateGoal={onUpdateGoal}
        onUpdateGoalUnits={onUpdateGoalUnits}
      />
    </ScrollView>
  );
};

const GoalModalBody = ({
  habit,
  onClose,
  onUpdateGoal,
  onUpdateGoalUnits,
  onLogUnit,
  onUpdateHabit,
}: GoalModalBodyProps) => {
  const [showEmojiSelector, setShowEmojiSelector] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const goalGroup = useGoalGroup(habit);
  const { userTimezone } = useAuth();
  const { m, fill } = useMarkersWithStarFill(habit, onUpdateGoal, onLogUnit, userTimezone);
  const log = useLogState(habit, onLogUnit, userTimezone);

  return (
    <View
      testID="goal-modal-card"
      style={[styles.modalContent, { borderTopColor: STAGE_COLORS[habit.stage] }]}
    >
      <GoalModalHeader
        habit={habit}
        goalGroup={goalGroup}
        showEmojiSelector={showEmojiSelector}
        setShowEmojiSelector={setShowEmojiSelector}
        onClose={onClose}
        onUpdateHabit={onUpdateHabit}
        isEditing={isEditing}
        onToggleEdit={() => setIsEditing((prev) => !prev)}
      />
      {/* Progress bar stays visible; the pencil only collapses the editor. */}
      <GoalProgressBar {...buildProgressBarProps(habit, m, userTimezone, fill)} />
      {isEditing && (
        <GoalEditRegion
          habit={habit}
          onUpdateGoal={onUpdateGoal}
          onUpdateGoalUnits={onUpdateGoalUnits}
        />
      )}
      <LogUnitSection {...log} />
      <GoalEditConfirmDialog m={m} />
    </View>
  );
};

export const GoalModal = ({
  visible,
  habit,
  onClose,
  onUpdateGoal,
  onUpdateGoalUnits,
  onLogUnit,
  onUpdateHabit,
}: GoalModalProps) => {
  if (!habit) return null;

  return (
    <Modal visible={visible} transparent animationType="slide" onRequestClose={onClose}>
      <View style={styles.modalOverlay}>
        {/* Sibling backdrop, rendered first so the body stacks above it on web. */}
        <Pressable
          testID="goal-modal-backdrop"
          onPress={onClose}
          style={StyleSheet.absoluteFill}
          accessibilityLabel="Close"
          accessibilityRole="button"
        />
        <GoalModalBody
          habit={habit}
          onClose={onClose}
          onUpdateGoal={onUpdateGoal}
          onUpdateGoalUnits={onUpdateGoalUnits}
          onLogUnit={onLogUnit}
          onUpdateHabit={onUpdateHabit}
        />
      </View>
    </Modal>
  );
};

const goalGroupBadgeStyles = StyleSheet.create({
  container: {
    alignSelf: 'flex-start',
    flexDirection: 'row',
    alignItems: 'center',
    gap: 4,
    backgroundColor: '#f0ede6',
    borderRadius: 12,
    paddingHorizontal: 10,
    paddingVertical: 4,
    marginBottom: 8,
  },
  text: {
    fontSize: 12,
    color: '#555',
    fontStyle: 'italic',
  },
});

const editRegionStyles = StyleSheet.create({
  region: { flexShrink: 1 },
});

const editToggleStyles = StyleSheet.create({
  button: {
    minWidth: touchTarget.minimum,
    minHeight: touchTarget.minimum,
    alignItems: 'center',
    justifyContent: 'center',
    paddingHorizontal: SPACING.xs,
  },
});

export default GoalModal;
