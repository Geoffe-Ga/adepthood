import { Check, ChevronDown, ChevronUp, Flower2, Lock, X } from 'lucide-react-native';
import React, { useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  InteractionManager,
  type LayoutChangeEvent,
  Modal,
  type NativeScrollEvent,
  type NativeSyntheticEvent,
  Pressable,
  ScrollView,
  StyleSheet,
  type StyleProp,
  Text,
  type TextStyle,
  TouchableOpacity,
  View,
  type ViewStyle,
} from 'react-native';

import type { HabitHistoryItem, PracticeHistoryItem, StageHistoryResponse } from '../../api';
import { stages as stagesApi } from '../../api';
import { MAP_BACKGROUND_URI } from '../../constants/images';
import { useAppNavigation } from '../../navigation/hooks';
import { useScreenEnabled } from '../../navigation/useScreenFlags';
import { useDaysUntilStage, useDerivedCurrentStage } from '../../store/useProgramProgression';
import {
  selectCurrentStage,
  selectCycleNumber,
  selectStages,
  selectStagesAttempted,
  selectStagesError,
  selectStagesLoading,
  useStageStore,
} from '../../store/useStageStore';

import { BEGIN_AGAIN_COPY } from './beginAgain';
import { useBeginAgainGuard } from './hooks/useBeginAgainGuard';
import { useJourneySummary } from './hooks/useJourneySummary';
import { useStageAnchors } from './hooks/useStageAnchors';
import type { UseStageAnchorsResult } from './hooks/useStageAnchors';
import { useWheelBalance } from './hooks/useWheelBalance';
import {
  formatMinutes,
  progressionSentence,
  rankedStats,
  unlockTimeline,
} from './journeyNarrative';
import { focusScrollOffset, lensCaption, lensFrame } from './magnifierGeometry';
import type { LensCaption } from './magnifierGeometry';
import { MagnifierLens } from './MagnifierLens';
import styles, { MAP_ICON } from './Map.styles';
import MapDrawer from './MapDrawer';
import {
  ARROW_LABEL_LADDER,
  currentStageHoldsLensRoom,
  fitRightLabel,
  fitStageLine,
  fittedTitleFontSize,
  labelCorner,
  MAP_ROWS,
  noteCorner,
  RIGHT_LABEL_LINE_HEIGHT_RATIO,
  STAGE_DISPLAY,
  STAGE_LINE_LADDER,
  STAGE_PERSONA_LADDER,
} from './mapLayout';
import type { MapRow, StageDisplay } from './mapLayout';
import MapReturnEntry from './MapReturnEntry';
import { ProgressDoor } from './progress/ProgressDoor';
import {
  stageService,
  isStageUnlocked,
  isEndOfCycle,
  highestCompletedStage,
} from './services/stageService';
import { STAGE_COUNT, type StageData } from './stageData';
import { StageExpressionsSection } from './StageExpressionsSection';
import { stageCenterCellLabel, stageNodeLabel, THIN_FULLNESS } from './stageLegend';
import { StageModeSection } from './StageModeSection';
import { deriveStageVocabulary, mapWatermarkLines, rowCategory } from './stageVocabulary';
import type { StageVocabulary } from './stageVocabulary';
import { nominalAnchorY } from './waveGeometry';
import type { StageAnchors } from './waveGeometry';
import { WaveOverlay } from './WaveOverlay';

import { decorativeHidden } from '@/components/a11yHidden';
import { Button } from '@/components/Button';
import {
  DrawerNavSection,
  ScreenDrawer,
  useScreenDrawer,
  type ScreenDrawerState,
} from '@/components/drawer';
import { Celebration } from '@/components/feedback/Celebration';
import { Glyph } from '@/components/Glyph';
import { ContentContainer } from '@/components/layout/ContentContainer';
import { hyphenate } from '@/design/hyphenation';
import { colors } from '@/design/tokens';

/** Lookup of stage number → StageData for resolving row/arrow content. */
type StageLookup = Readonly<Record<number, StageData | undefined>>;

/** Wheel-of-wholeness fullness (0..1) keyed by stage number; absent reads thin. */
type FullnessLookup = Readonly<Record<number, number>>;

/**
 * Everything a stage's cells render: its words, derived from the served stage
 * (#2666), beside its static practice line and artwork colours.
 */
type StageCopy = StageDisplay & StageVocabulary;

/**
 * The watermark lines every title cell sizes against, so EMPTINESS and UNITY
 * share one ramp step. Provided once by ``MapGrid`` from the loaded stages.
 */
const WatermarkLinesContext = React.createContext<readonly string[]>([]);

const FULL_PROGRESS = 1;

// --- Sub-components ---
//
// One responsive row grid is the single source of vertical truth. Each stage is
// a flex row [LeftCell | CenterCell | RightCell]; the three columns are siblings
// in the same row, so a stage's text, glyph and label always share its baseline
// however the copy wraps. The Map reads with no PNG.

/** Which corner of the center cell a stage's annotations hug (``labelCorner``). */
type LabelCorner = 'left' | 'right';

/** Text-align variant for each corner, keyed to avoid a nested ternary. */
const UNLOCK_ALIGN_STYLE: Readonly<Record<LabelCorner, StyleProp<TextStyle>>> = {
  left: styles.unlockTimelineLeft,
  right: styles.unlockTimelineRight,
};

/** The label side's half-lane each corner's locked note is confined to. */
const LOCKED_NOTE_STYLE: Readonly<Record<LabelCorner, StyleProp<ViewStyle>>> = {
  left: styles.lockedNoteLeft,
  right: styles.lockedNoteRight,
};

/** The label side's corner each completed stage's check badge is pinned to. */
const BADGE_CORNER_STYLE: Readonly<Record<LabelCorner, StyleProp<ViewStyle>>> = {
  left: styles.completedBadgeLeft,
  right: styles.completedBadgeRight,
};

/**
 * "Opens in N days" / opening-condition copy for a locked stage, computed from
 * the existing calendar drip (no new backend). Falls back to the condition when
 * no program anchor is set. Its text aligns to the note's corner so the copy
 * reads away from the wave strand.
 */
const UnlockTimeline = ({
  stageNumber,
  corner,
}: {
  stageNumber: number;
  corner: LabelCorner;
}): React.JSX.Element => {
  const daysUntil = useDaysUntilStage(stageNumber);
  const alignStyle = UNLOCK_ALIGN_STYLE[corner];
  return (
    <Text style={[styles.unlockTimeline, alignStyle]} testID={`stage-unlock-${stageNumber}`}>
      {unlockTimeline(daysUntil)}
    </Text>
  );
};

/**
 * A locked stage's note in its center cell: the padlock and the unlock estimate
 * in one row, confined to the half of the cell on the label's side -- the half
 * the wave leaves free through the stage's band (#2657). The padlock sits on
 * the cell's outer edge, so the row mirrors between the two corners.
 */
const LockedNote = ({
  stageNumber,
  corner,
}: {
  stageNumber: number;
  corner: LabelCorner;
}): React.JSX.Element => {
  // Named, so the browser lane can measure where it sits (an icon is not text).
  const padlock = (
    <Lock {...decorativeHidden()} {...MAP_ICON.lock} testID={`stage-lock-${stageNumber}-1`} />
  );
  return (
    <View style={[styles.lockedNote, LOCKED_NOTE_STYLE[corner]]}>
      {corner === 'left' ? padlock : null}
      <UnlockTimeline stageNumber={stageNumber} corner={corner} />
      {corner === 'right' ? padlock : null}
    </View>
  );
};

interface StageCellProps {
  stage: StageData;
  display: StageCopy;
  locked: boolean;
  /** The stage the person is standing in; both tap targets announce it. */
  current: boolean;
  onPress: (_stage: StageData) => void;
}

interface StageTextBlockProps extends StageCellProps {
  /** Wheel-of-wholeness fullness (0..1) for this Aspect; drives emphasis + a11y. */
  fullness: number;
  /** Draw the soft within-row rule above this stage (false for a row's top stage). */
  showTopDivider: boolean;
}

// Left cell: colored stage text (the -0 tap target); the wheel overlay adds
// a11y only — unlocked stages always render at full opacity. A locked stage's
// padlock sits inline on the far left, so the three text lines keep the full
// height of the box and stay vertically centered.

/**
 * One left-column stage line, fitted to the block's measured width on a ramp
 * step of its ladder (``fitStageLine``): one line where a step fits, wrapped at
 * the floor where none does. No ``adjustsFontSizeToFit``: on native it would
 * shrink the copy off the ramp.
 */
const FittedStageLine = ({
  text,
  color,
  width,
  ladder,
  baseStyle,
}: {
  text: string;
  color: string;
  width: number;
  ladder: readonly number[];
  baseStyle: StyleProp<TextStyle>;
}): React.JSX.Element => {
  const { fontSize, numberOfLines } = fitStageLine(text, width, ladder);
  return (
    <Text style={[baseStyle, { color, fontSize }]} numberOfLines={numberOfLines}>
      {text}
    </Text>
  );
};

/** The three fitted stage lines (persona / descriptor / practice), stacked. */
const StageLines = ({
  display,
  width,
}: {
  display: StageCopy;
  width: number;
}): React.JSX.Element => (
  <>
    <FittedStageLine
      text={display.persona}
      color={display.leftTextColor}
      width={width}
      ladder={STAGE_PERSONA_LADDER}
      baseStyle={styles.personaText}
    />
    <FittedStageLine
      text={display.descriptor}
      color={display.leftTextColor}
      width={width}
      ladder={STAGE_LINE_LADDER}
      baseStyle={styles.lineText}
    />
    <FittedStageLine
      text={display.practice}
      color={display.leftTextColor}
      width={width}
      ladder={STAGE_LINE_LADDER}
      baseStyle={styles.lineText}
    />
  </>
);

const StageTextBlock = ({
  stage,
  display,
  locked,
  current,
  fullness,
  showTopDivider,
  onPress,
}: StageTextBlockProps): React.JSX.Element => {
  const [width, setWidth] = useState(0);
  return (
    <TouchableOpacity
      testID={`stage-hotspot-${display.stageNumber}-0`}
      style={[
        styles.stageBlock,
        showTopDivider ? styles.horizontalDivider : null,
        locked ? styles.locked : null,
      ]}
      onPress={() => onPress(stage)}
      accessibilityRole="button"
      accessibilityLabel={stageNodeLabel(display, fullness, { locked, current })}
    >
      {locked ? (
        <View style={styles.lockLeft}>
          <Lock
            {...decorativeHidden()}
            {...MAP_ICON.lock}
            testID={`stage-lock-${display.stageNumber}-0`}
          />
        </View>
      ) : null}
      <View
        style={styles.stageLines}
        testID={`stage-text-fit-${display.stageNumber}`}
        onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
      >
        <StageLines display={display} width={width} />
      </View>
    </TouchableOpacity>
  );
};

// --- Center cell: label/title, lock, badge (the -1 tap); the wave overlay now
// carries the directional/polarity read behind these cells ----------------

// Corner-hugging Aspect-label block: the arrow word plus, when locked, its
// padlock and unlock estimate, grouped against the corner opposite the wave's
// return pole.
// A stretch wrapper measures the full center-cell width so the word's fitted
// ramp step (fitStageLine) steps down only when the cell is genuinely too narrow.
const AspectLabelBlock = ({
  display,
  locked,
}: {
  display: StageCopy;
  locked: boolean;
}): React.JSX.Element => {
  const [width, setWidth] = useState(0);
  const corner = labelCorner(display.stageNumber);
  const blockStyle = corner === 'left' ? styles.labelBlockLeft : styles.labelBlockRight;
  const { fontSize, numberOfLines } = fitStageLine(display.arrowLabel, width, ARROW_LABEL_LADDER);
  return (
    <View
      style={styles.labelFit}
      testID={`aspect-label-fit-${display.stageNumber}`}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
    >
      <View style={blockStyle} testID={`aspect-label-${display.stageNumber}`}>
        <Text style={[styles.arrowLabelText, { fontSize }]} numberOfLines={numberOfLines}>
          {display.arrowLabel}
        </Text>
        {locked ? <LockedNote stageNumber={display.stageNumber} corner={corner} /> : null}
      </View>
    </View>
  );
};

/**
 * EMPTINESS / UNITY watermark sized to its measured cell width. Both lines take
 * ``fittedTitleFontSize``'s one ramp step, fitted to the longer of the served
 * watermarks, so the watermark reads at one size on a single un-hyphenated
 * line everywhere; no ``adjustsFontSizeToFit``, which would shrink it off the
 * ramp on native.
 */
const FittedTitle = ({ title }: { title: string }): React.JSX.Element => {
  const [width, setWidth] = useState(0);
  const lines = useContext(WatermarkLinesContext);
  return (
    <View
      style={styles.titleFit}
      testID={`title-fit-${title}`}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
    >
      <Text
        style={[styles.titleText, { fontSize: fittedTitleFontSize(width, lines) }]}
        numberOfLines={1}
      >
        {title}
      </Text>
    </View>
  );
};

/**
 * Right-column category label sized to its measured cell width, mirroring the
 * ``FittedTitle`` idiom. The word is the row's category as the server serves
 * it. The full word is preferred on one un-hyphenated line at the largest ramp
 * step it fits; only a word too long for the floor falls back to its
 * ``hyphenate`` lines. No line is capped with
 * ``numberOfLines``: the width estimate is not conservative for every serif
 * face, so a line that runs wide wraps rather than being cut to an ellipsis,
 * and a line that fits stays on one line on its own. The Android
 * break props are unconditional (no-ops on iOS/web) so the platform never
 * inserts its own hyphenation.
 */
const FittedRightLabel = ({ label }: { label: string }): React.JSX.Element => {
  const [width, setWidth] = useState(0);
  const { lines, fontSize } = fitRightLabel(label, hyphenate(label), width);
  const lineHeight = fontSize * RIGHT_LABEL_LINE_HEIGHT_RATIO;
  return (
    <View
      testID={`right-label-fit-${label}`}
      onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
    >
      {lines.map((line) => (
        <Text
          key={line}
          style={[styles.rightLabelText, { fontSize, lineHeight }]}
          android_hyphenationFrequency="none"
          textBreakStrategy="simple"
        >
          {line}
        </Text>
      ))}
    </View>
  );
};

// Title rows (9, 10) keep their centered serif heading, with a locked note in
// the stage's corner beneath it; every other stage shows its corner-hugging
// Aspect-label block instead of a centered word.
const CenterContent = ({
  display,
  locked,
}: {
  display: StageCopy;
  locked: boolean;
}): React.JSX.Element | null => {
  const title = display.watermark;
  if (title) {
    return (
      <>
        <FittedTitle title={title} />
        {locked ? (
          <LockedNote stageNumber={display.stageNumber} corner={noteCorner(display.stageNumber)} />
        ) : null}
      </>
    );
  }
  if (!display.arrowLabel) {
    return null;
  }
  return <AspectLabelBlock display={display} locked={locked} />;
};

interface StageCenterCellProps extends StageCellProps {
  /** Draw the soft within-row rule above this stage (false for a row's top stage). */
  showTopDivider: boolean;
}

const StageCenterCell = ({
  stage,
  display,
  locked,
  current,
  onPress,
  showTopDivider,
}: StageCenterCellProps): React.JSX.Element => (
  <TouchableOpacity
    testID={`stage-hotspot-${display.stageNumber}-1`}
    style={[
      styles.centerStageCell,
      current && currentStageHoldsLensRoom(display.stageNumber) ? styles.currentStageCell : null,
      showTopDivider ? styles.horizontalDivider : null,
      locked ? styles.locked : null,
    ]}
    onPress={() => onPress(stage)}
    accessibilityRole="button"
    accessibilityLabel={stageCenterCellLabel(stage.title, stage.subtitle, { locked, current })}
  >
    <CenterContent display={display} locked={locked} />
    {stage.progress >= FULL_PROGRESS ? (
      <View
        style={[styles.completedBadge, BADGE_CORNER_STYLE[labelCorner(display.stageNumber)]]}
        testID={`stage-complete-${stage.stageNumber}`}
      >
        <Check {...decorativeHidden()} {...MAP_ICON.badge} />
      </View>
    ) : null}
    {/* Connector down to the stage below; stage 1 is the foot of the spiral. */}
    {display.stageNumber > 1 ? (
      <View style={styles.connector} testID={`stage-connection-${stage.stageNumber}`} />
    ) : null}
  </TouchableOpacity>
);

interface MapRowProps {
  row: MapRow;
  rowIndex: number;
  lookup: StageLookup;
  fullnessByStage: FullnessLookup;
  currentStage: number | null;
  onPress: (_stage: StageData) => void;
  onRowLayout: UseStageAnchorsResult['onRowLayout'];
  onCellLayout: UseStageAnchorsResult['onCellLayout'];
}

/** A row's stages resolved to their loaded StageData + the copy derived from it. */
type ResolvedStage = { stage: StageData; display: StageCopy };

const resolveRowStages = (row: MapRow, lookup: StageLookup): ResolvedStage[] =>
  row.stageNumbers.flatMap((n) => {
    const stage = lookup[n];
    const display = STAGE_DISPLAY[n];
    if (!stage || !display) return [];
    return [{ stage, display: { ...display, ...deriveStageVocabulary(stage) } }];
  });

/**
 * One stage across the left and center columns: its colored text (the -0 tap
 * target) beside its glyph cell (the -1 tap target), in one row that is never
 * shorter than the taller of the two. The two cells share that row's height, so
 * a stage whose copy wraps or whose locked note runs long grows its own band
 * rather than spilling into the stage stacked with it, and its left and center
 * rules still meet. The row's layout is the stage's measured center for the
 * wave: it sits at the band's top edge, so its y is band-relative.
 */
interface StageRowProps extends ResolvedStage {
  /** Index of the band this stage sits in, for anchor measurement. */
  rowIndex: number;
  /** The band's top stage, which sits on the rule the band itself draws. */
  isTopOfBand: boolean;
  /** Wheel-of-wholeness fullness (0..1) for this Aspect. */
  fullness: number;
  currentStage: number | null;
  onPress: (_stage: StageData) => void;
  /** Record this stage's measured band-relative center on layout. */
  onCellLayout: UseStageAnchorsResult['onCellLayout'];
}

const StageRow = ({
  stage,
  display,
  rowIndex,
  isTopOfBand,
  fullness,
  currentStage,
  onPress,
  onCellLayout,
}: StageRowProps): React.JSX.Element => {
  const locked = !isStageUnlocked(stage, currentStage);
  const current = stage.stageNumber === currentStage;
  return (
    <View
      style={styles.stageRow}
      testID={`stage-row-${display.stageNumber}`}
      onLayout={(e) => onCellLayout(display.stageNumber, rowIndex, e)}
    >
      <View style={styles.leftCell}>
        <StageTextBlock
          stage={stage}
          display={display}
          locked={locked}
          current={current}
          fullness={fullness}
          // A band's top stage sits on the rule the band itself draws; only the
          // stage(s) stacked below it carry the within-band line, in both cells.
          showTopDivider={!isTopOfBand}
          onPress={onPress}
        />
      </View>
      <View style={styles.centerCell}>
        <StageCenterCell
          stage={stage}
          display={display}
          locked={locked}
          current={current}
          onPress={onPress}
          showTopDivider={!isTopOfBand}
        />
      </View>
    </View>
  );
};

/** One grid band: its stages' rows stacked beside one aspect label. */
const MapRowView = ({
  row,
  rowIndex,
  lookup,
  fullnessByStage,
  currentStage,
  onPress,
  onRowLayout,
  onCellLayout,
}: MapRowProps): React.JSX.Element => {
  const resolved = resolveRowStages(row, lookup);
  const category = rowCategory(row.stageNumbers, lookup);
  return (
    <View
      style={[
        styles.groupRow,
        { flex: row.stageNumbers.length },
        // Full-width rule between aspect bands; the first row hugs the header,
        // so it takes no top line (avoids a double rule under it).
        rowIndex > 0 ? styles.horizontalDivider : null,
      ]}
      testID={`map-row-${category ?? row.stageNumbers.join('-')}`}
      onLayout={(e) => onRowLayout(rowIndex, e)}
    >
      <View style={styles.bandStages}>
        {resolved.map(({ stage, display }, index) => (
          <StageRow
            key={stage.stageNumber}
            stage={stage}
            display={display}
            rowIndex={rowIndex}
            isTopOfBand={index === 0}
            fullness={fullnessByStage[stage.stageNumber] ?? THIN_FULLNESS}
            currentStage={currentStage}
            onPress={onPress}
            onCellLayout={onCellLayout}
          />
        ))}
      </View>
      <View style={styles.rightCell}>
        <View style={styles.rightLabelInset}>
          {category ? <FittedRightLabel label={category} /> : null}
        </View>
      </View>
    </View>
  );
};

const StageMetadataSection = ({ stage }: { stage: StageData }): React.JSX.Element => (
  <View style={styles.metadataSection} testID="stage-metadata">
    <View style={styles.metadataRow}>
      <Text style={styles.metadataLabel}>Category</Text>
      <Text style={styles.metadataValue}>{stage.category}</Text>
    </View>
    <View style={styles.metadataRow}>
      <Text style={styles.metadataLabel}>Aspect</Text>
      <Text style={styles.metadataValue}>{stage.aspect}</Text>
    </View>
    <View style={styles.metadataRow}>
      <Text style={styles.metadataLabel}>Growing Up</Text>
      <Text style={styles.metadataValue}>{stage.growingUpStage}</Text>
    </View>
    <View style={styles.metadataRow}>
      <Text style={styles.metadataLabel}>Polarity</Text>
      <Text style={styles.metadataValue}>{stage.divineGenderPolarity}</Text>
    </View>
    <View style={styles.metadataRow}>
      <Text style={styles.metadataLabel}>Free Will</Text>
      <Text style={styles.metadataValue}>{stage.relationshipToFreeWill}</Text>
    </View>
    {stage.freeWillDescription ? (
      <Text style={styles.freeWillDescription}>{stage.freeWillDescription}</Text>
    ) : null}
  </View>
);

const StageProgressSection = ({ stage }: { stage: StageData }): React.JSX.Element => (
  <View style={styles.progressContainer}>
    <Text style={styles.progressLabel}>Progress: {Math.round(stage.progress * 100)}%</Text>
    <View style={styles.progressBar}>
      <View
        style={[
          styles.progressFill,
          { width: `${stage.progress * 100}%`, backgroundColor: stage.color },
        ]}
        testID="progress-fill"
      />
    </View>
  </View>
);

interface ActionLinksProps {
  stage: StageData;
  onNavigate: (_screen: 'Practice' | 'Course' | 'Journal', _stage: StageData) => void;
}

// Ranked actions: the stage's Course is the primary continuation, above the
// two distinct secondary destinations. Test ids name destinations, not rank.
// Each link is offered only while the screen it opens is shown (#4017): a door
// into a screen that was set aside would land on nothing.
const ActionLinks = ({ stage, onNavigate }: ActionLinksProps): React.JSX.Element | null => {
  const courseShown = useScreenEnabled('enable_course');
  const practiceShown = useScreenEnabled('enable_practices');
  const journalShown = useScreenEnabled('enable_journal');
  const secondaryShown = practiceShown || journalShown;
  if (!courseShown && !secondaryShown) return null;
  return (
    <View style={styles.actions} testID="stage-actions">
      {courseShown ? <PrimaryActionLink stage={stage} onNavigate={onNavigate} /> : null}
      {secondaryShown ? (
        <View style={styles.secondaryActionsRow} testID="stage-secondary-actions">
          {practiceShown ? <PracticeActionLink stage={stage} onNavigate={onNavigate} /> : null}
          {journalShown ? <JournalActionLink stage={stage} onNavigate={onNavigate} /> : null}
        </View>
      ) : null}
    </View>
  );
};

/** The stage's Course: the primary continuation. */
const PrimaryActionLink = ({ stage, onNavigate }: ActionLinksProps): React.JSX.Element => (
  <TouchableOpacity
    testID="course-link"
    style={styles.primaryAction}
    onPress={() => onNavigate('Course', stage)}
    accessibilityRole="button"
    accessibilityLabel="Continue this stage"
  >
    <Text style={styles.primaryActionText}>Continue</Text>
  </TouchableOpacity>
);

/** Practice this stage. */
const PracticeActionLink = ({ stage, onNavigate }: ActionLinksProps): React.JSX.Element => (
  <TouchableOpacity
    testID="practice-link"
    style={styles.secondaryAction}
    onPress={() => onNavigate('Practice', stage)}
    accessibilityRole="button"
    accessibilityLabel="Practice this stage"
  >
    <Text style={styles.secondaryActionText}>Practice</Text>
  </TouchableOpacity>
);

/** Journal about this stage. */
const JournalActionLink = ({ stage, onNavigate }: ActionLinksProps): React.JSX.Element => (
  <TouchableOpacity
    testID="journal-link"
    style={styles.secondaryAction}
    onPress={() => onNavigate('Journal', stage)}
    accessibilityRole="button"
    accessibilityLabel="Journal about this stage"
  >
    <Text style={styles.secondaryActionText}>Journal</Text>
  </TouchableOpacity>
);

const GOAL_TIER_COLORS: Record<string, string> = {
  low: colors.medal.bronze,
  clear: colors.medal.silver,
  stretch: colors.medal.gold,
};

const GOAL_TIER_LABELS: Record<string, string> = {
  low: 'Low',
  clear: 'Clear',
  stretch: 'Stretch',
};

const PracticeHistoryRow = ({ item }: { item: PracticeHistoryItem }): React.JSX.Element => (
  <View style={styles.historyItem} testID="practice-history-item">
    <View style={styles.historyItemIcon}>
      <Flower2 {...decorativeHidden()} {...MAP_ICON.historyItem} />
    </View>
    <Text style={styles.historyItemName}>{item.name}</Text>
    <Text style={styles.historyItemDetail}>
      {item.sessions_completed} sessions, {formatMinutes(item.total_minutes)}
    </Text>
  </View>
);

const HabitHistoryRow = ({ item }: { item: HabitHistoryItem }): React.JSX.Element => (
  <View style={styles.historyItem} testID="habit-history-item">
    <Text style={styles.historyItemIcon}>{item.icon}</Text>
    <Text style={styles.historyItemName}>
      {item.name} · {item.best_streak}d streak
    </Text>
    <View style={styles.goalBadges}>
      {Object.entries(item.goals_achieved).map(([tier, achieved]) => (
        <View
          key={tier}
          style={[
            styles.goalBadge,
            {
              backgroundColor: achieved
                ? (GOAL_TIER_COLORS[tier] ?? colors.text.tertiary)
                : 'rgba(255,255,255,0.15)',
            },
          ]}
          testID={`goal-badge-${tier}`}
        >
          <Text style={styles.goalBadgeText}>{GOAL_TIER_LABELS[tier] ?? tier[0]}</Text>
        </View>
      ))}
    </View>
  </View>
);

const RankedStatsRow = ({
  history,
}: {
  history: StageHistoryResponse;
}): React.JSX.Element | null => {
  const stats = rankedStats(history);
  if (stats.length === 0) return null;
  return (
    <View style={styles.rankedStatsRow} testID="ranked-stats">
      {stats.map((stat) => (
        <View key={stat.key} style={styles.rankedStat} testID={`ranked-stat-${stat.key}`}>
          <Text style={styles.rankedStatValue}>{stat.value}</Text>
          <Text style={styles.rankedStatLabel}>{stat.label}</Text>
        </View>
      ))}
    </View>
  );
};

/** One progression sentence + the ranked headline stats for the stage. */
const JourneyNarrativeBlock = ({
  history,
}: {
  history: StageHistoryResponse;
}): React.JSX.Element => (
  <View testID="journey-narrative">
    <Text style={styles.progressionSentence} testID="progression-sentence">
      {progressionSentence(history)}
    </Text>
    <RankedStatsRow history={history} />
  </View>
);

const HistoryContent = ({ history }: { history: StageHistoryResponse }): React.JSX.Element => (
  <View testID="history-content">
    <JourneyNarrativeBlock history={history} />
    {history.practices.length > 0 && (
      <>
        <Text style={styles.historySubheading}>Practices</Text>
        {history.practices.map((p) => (
          <PracticeHistoryRow key={p.name} item={p} />
        ))}
      </>
    )}
    {history.habits.length > 0 && (
      <>
        <Text style={styles.historySubheading}>Habits</Text>
        {history.habits.map((h) => (
          <HabitHistoryRow key={h.name} item={h} />
        ))}
      </>
    )}
  </View>
);

const HistoryBody = ({
  loading,
  error,
  history,
  onRetry,
}: {
  loading: boolean;
  error: boolean;
  history: StageHistoryResponse | null;
  onRetry: () => void;
}): React.JSX.Element | null => {
  const hasContent =
    history !== null && (history.practices.length > 0 || history.habits.length > 0);

  if (loading) {
    return (
      <View style={styles.historyStatus} testID="history-loading">
        <ActivityIndicator size="small" color={colors.text.light} />
      </View>
    );
  }
  // A failed fetch is distinct from a genuinely empty stage: show an error +
  // retry instead of the "begin this stage" empty copy.
  if (error) {
    return (
      <View style={styles.historyStatus} testID="history-error">
        <Text style={styles.historyErrorText}>Couldn&apos;t load your journey for this stage.</Text>
        <TouchableOpacity
          onPress={onRetry}
          accessibilityRole="button"
          accessibilityLabel="Try again"
          style={styles.historyRetry}
          testID="history-retry"
        >
          <Text style={styles.historyRetryText}>Try again</Text>
        </TouchableOpacity>
      </View>
    );
  }
  if (!hasContent) {
    return (
      <Text style={styles.historyEmpty} testID="history-empty">
        Begin this stage to start tracking your journey
      </Text>
    );
  }
  return history !== null ? <HistoryContent history={history} /> : null;
};

interface StageHistorySectionProps {
  stageNumber: number;
  isUnlocked: boolean;
}

const StageHistorySection = ({
  stageNumber,
  isUnlocked,
}: StageHistorySectionProps): React.JSX.Element | null => {
  const [expanded, setExpanded] = useState(false);
  const [history, setHistory] = useState<StageHistoryResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState(false);

  const loadHistory = useCallback(() => {
    setLoading(true);
    setError(false);
    stagesApi
      .history(stageNumber)
      // Track failure explicitly so a rejected fetch is separable from a
      // resolved-but-empty history (which keeps its "begin this stage" copy).
      .then(setHistory)
      .catch(() => setError(true))
      .finally(() => setLoading(false));
  }, [stageNumber]);

  useEffect(() => {
    // Auto-fetch once on expand. The ``error`` guard means a failed fetch is
    // NOT silently re-attempted on collapse→re-expand — the user retries
    // explicitly via the error state's "Try again" (which clears ``error``).
    if (!expanded || !isUnlocked || history !== null || error || loading) return;
    loadHistory();
  }, [expanded, isUnlocked, history, error, loading, loadHistory]);

  if (!isUnlocked) return null;
  const HistoryChevron = expanded ? ChevronUp : ChevronDown;

  return (
    <View style={styles.historySection} testID="history-section">
      <TouchableOpacity
        style={styles.historyHeader}
        onPress={() => setExpanded((prev) => !prev)}
        testID="history-toggle"
      >
        <Text style={styles.historyTitle}>Your Journey</Text>
        <HistoryChevron {...decorativeHidden()} {...MAP_ICON.historyToggle} />
      </TouchableOpacity>
      {expanded && (
        <HistoryBody loading={loading} error={error} history={history} onRetry={loadHistory} />
      )}
    </View>
  );
};

interface ModalBodyProps {
  stage: StageData;
  onClose: () => void;
  onNavigate: (_screen: 'Practice' | 'Course' | 'Journal', _stage: StageData) => void;
}

const ModalBody = ({ stage, onClose, onNavigate }: ModalBodyProps): React.JSX.Element => (
  <ScrollView showsVerticalScrollIndicator={false}>
    <TouchableOpacity
      testID="close-modal"
      style={styles.closeButton}
      onPress={onClose}
      accessibilityRole="button"
      accessibilityLabel="Close stage details"
    >
      <Glyph icon={X} textStyle={styles.closeText} />
    </TouchableOpacity>
    <View style={styles.titleRow}>
      <View style={[styles.colorDot, { backgroundColor: stage.color }]} />
      <Text style={styles.modalTitle}>{stage.title}</Text>
    </View>
    <Text style={styles.modalSubtitle}>{stage.subtitle}</Text>
    <StageProgressSection stage={stage} />
    <StageMetadataSection stage={stage} />
    <StageModeSection mode={stage.mode} chord={stage.chord} />
    <StageExpressionsSection manifestations={stage.manifestations} />
    {stage.isUnlocked && (
      <StageHistorySection stageNumber={stage.stageNumber} isUnlocked={stage.isUnlocked} />
    )}
    <View style={styles.separator} />
    <ActionLinks stage={stage} onNavigate={onNavigate} />
  </ScrollView>
);

interface StageDetailModalProps {
  activeStage: StageData | null;
  onClose: () => void;
  onNavigate: (_screen: 'Practice' | 'Course' | 'Journal', _stage: StageData) => void;
}

const StageDetailModal = ({
  activeStage,
  onClose,
  onNavigate,
}: StageDetailModalProps): React.JSX.Element => (
  <Modal visible={!!activeStage} transparent animationType="slide" onRequestClose={onClose}>
    <Pressable style={styles.modalOverlay} onPress={onClose} testID="modal-overlay">
      <Pressable
        style={[styles.modalContent, activeStage ? { borderLeftColor: activeStage.color } : null]}
        onPress={() => {}}
        testID="stage-modal"
      >
        {activeStage && <ModalBody stage={activeStage} onClose={onClose} onNavigate={onNavigate} />}
      </Pressable>
    </Pressable>
  </Modal>
);

/**
 * How long the cold-start spinner may hold the whole screen before it offers a
 * way out. ``loading`` only flips back when the request settles, so a dropped
 * connection, a backgrounded app or a proxy holding the socket open leaves it
 * true for good — long enough that a slow-but-alive network still lands first,
 * short enough that nobody is asked to trust an indefinite spinner.
 */
export const MAP_LOADING_TIMEOUT_MS = 12_000;

// The cold start's last dead end: a spinner with no timeout and nothing to
// press. After a bounded wait it says so plainly and offers the same explicit
// "Try again" the error and empty states use; retrying re-arms the wait, so a
// second slow attempt gets the spinner rather than a stale message.
const MapLoadingTimedOut = ({ onRetry }: { onRetry: () => void }): React.JSX.Element => (
  <View
    style={styles.centered}
    testID="map-loading-timeout"
    accessibilityRole="alert"
    accessibilityLiveRegion="polite"
  >
    <Text style={styles.emptyText}>Your map is taking longer than it should.</Text>
    <Text style={styles.errorHint}>
      It may still be on its way. Check your connection and try again.
    </Text>
    <TouchableOpacity
      onPress={onRetry}
      accessibilityRole="button"
      accessibilityLabel="Try again"
      style={styles.errorRetry}
      testID="map-loading-retry"
    >
      <Text style={styles.errorRetryText}>Try again</Text>
    </TouchableOpacity>
  </View>
);

const MapLoading = ({ onRetry }: { onRetry: () => void }): React.JSX.Element => {
  const [timedOut, setTimedOut] = useState(false);
  useEffect(() => {
    if (timedOut) return undefined;
    const timer = setTimeout(() => setTimedOut(true), MAP_LOADING_TIMEOUT_MS);
    return () => clearTimeout(timer);
  }, [timedOut]);

  const handleRetry = useCallback(() => {
    setTimedOut(false);
    onRetry();
  }, [onRetry]);

  if (timedOut) return <MapLoadingTimedOut onRetry={handleRetry} />;
  return (
    <View style={styles.centered} testID="map-loading">
      <ActivityIndicator size="large" color={styles.loadingText.color} />
      <Text style={styles.loadingText}>Loading stages...</Text>
    </View>
  );
};

// Cold-start failure: announce it, say what to do, and offer the same explicit
// retry the refresh banner and history error use — never a silent auto-retry.
const MapError = ({
  message,
  onRetry,
}: {
  message: string;
  onRetry: () => void;
}): React.JSX.Element => (
  <View
    style={styles.centered}
    testID="map-error"
    accessibilityRole="alert"
    accessibilityLiveRegion="polite"
  >
    <Text style={styles.errorText}>{message}</Text>
    <Text style={styles.errorHint}>
      Your map isn&apos;t lost — it just couldn&apos;t load. Check your connection and try again.
    </Text>
    <TouchableOpacity
      onPress={onRetry}
      accessibilityRole="button"
      accessibilityLabel="Try again"
      style={styles.errorRetry}
      testID="map-error-retry"
    >
      <Text style={styles.errorRetryText}>Try again</Text>
    </TouchableOpacity>
  </View>
);

// A load that succeeded with nothing: calm, not alarming — say so plainly and
// offer the same explicit retry, rather than leaving a spinner or a blank grid.
const MapEmpty = ({ onRetry }: { onRetry: () => void }): React.JSX.Element => (
  <View style={styles.centered} testID="map-empty">
    <Text style={styles.emptyText}>The map has nothing to show yet.</Text>
    <Text style={styles.errorHint}>
      Your stages haven&apos;t arrived from the server. Try again in a moment.
    </Text>
    <TouchableOpacity
      onPress={onRetry}
      accessibilityRole="button"
      accessibilityLabel="Try again"
      style={styles.errorRetry}
      testID="map-empty-retry"
    >
      <Text style={styles.errorRetryText}>Try again</Text>
    </TouchableOpacity>
  </View>
);

// Non-blocking banner for a refresh that failed while cached stages are shown,
// so a stale map no longer hides the failure (the cold-start MapError covers
// the no-stages case). Retry re-runs the same loader.
const MapRefreshErrorBanner = ({ onRetry }: { onRetry: () => void }): React.JSX.Element => (
  <View style={styles.refreshBanner} testID="map-refresh-error">
    <Text style={styles.refreshBannerText}>
      Couldn&apos;t refresh the map. Showing your last saved progress.
    </Text>
    <TouchableOpacity
      onPress={onRetry}
      accessibilityRole="button"
      accessibilityLabel="Try again"
      style={styles.refreshRetry}
      testID="map-refresh-retry"
    >
      <Text style={styles.refreshRetryText}>Try again</Text>
    </TouchableOpacity>
  </View>
);

interface MapGridProps {
  lookup: StageLookup;
  fullnessByStage: FullnessLookup;
  currentStage: number | null;
  /** The stage the magnifier lens rests on. */
  focusedStage: number;
  onSelectStage: (_stage: StageData) => void;
  /** A lens drag released over a new stage settles focus there. */
  onSettleStage: (_stageNumber: number) => void;
  /** A tap on the lens opens the focused stage's detail modal. */
  onOpenStage: (_stageNumber: number) => void;
  /** The lens is held (true) or let go (false); the scroller stands still meanwhile. */
  onLensDragActiveChange: (_active: boolean) => void;
  /** The focused stage's anchor, in grid pixels, each time the focus moves. */
  onFocusAnchor: (_anchorY: number, _halfExtent: number) => void;
}

// Optional decorative backdrop. The grid is fully legible without it (#766), so
// a missing PNG is a faint no-op rather than a third-party placeholder. The
// absolute-fill layer is always non-interactive so it never intercepts touches
// meant for the grid or its surrounding padding; the art (when configured) sits
// inside the same non-interactive wrapper.
export const MapBackdrop = ({
  uri = MAP_BACKGROUND_URI,
}: {
  uri?: string | null;
}): React.JSX.Element => (
  <View style={styles.backdrop} testID="map-background" pointerEvents="none">
    {uri ? <Image source={{ uri }} resizeMode="contain" style={StyleSheet.absoluteFill} /> : null}
  </View>
);

interface JourneyHeaderProps {
  currentStage: number;
  cycleNumber: number;
}

/** Compact momentum read at the top of the Map: "Stage N of 10 · Week W". */
const JourneyHeader = ({ currentStage, cycleNumber }: JourneyHeaderProps): React.JSX.Element => {
  const { read, cycleCaption } = useJourneySummary(currentStage, cycleNumber);
  return (
    <View style={styles.journeyHeader} testID="journey-read">
      <Text style={styles.journeyReadText}>{read}</Text>
      {cycleCaption ? (
        <Text style={styles.cycleIndicator} testID="cycle-indicator">
          {cycleCaption}
        </Text>
      ) : null}
    </View>
  );
};

/** End-of-arc "begin again" affordance: a gentle, declinable invitation the user chooses — never auto-invoked. */
const BeginAgainBlock = ({
  onBeginAgain,
  beginning,
}: {
  onBeginAgain: () => void;
  beginning: boolean;
}): React.JSX.Element => (
  <View style={styles.beginAgain} testID="begin-again">
    <Text style={styles.beginAgainHeading}>{BEGIN_AGAIN_COPY.heading}</Text>
    <Text style={styles.beginAgainBody}>{BEGIN_AGAIN_COPY.body}</Text>
    <View style={styles.beginAgainActions}>
      <Button
        label={BEGIN_AGAIN_COPY.action}
        variant="tertiary"
        onPress={onBeginAgain}
        // Disable while the first POST is in flight so a double-press can't
        // advance the cycle twice before ``loadStages`` hides this button.
        disabled={beginning}
        testID="begin-again-button"
        accessibilityLabel="Begin again — start a new cycle through the arc"
      />
    </View>
  </View>
);

/** Measured pixel size of the grid; zero until the first layout pass reports it. */
interface GridSize {
  width: number;
  height: number;
}

const EMPTY_GRID_SIZE: GridSize = { width: 0, height: 0 };

/** Track the grid's measured size, updated on every layout pass. */
const useGridSize = (): [GridSize, (_event: LayoutChangeEvent) => void] => {
  const [size, setSize] = useState<GridSize>(EMPTY_GRID_SIZE);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    const { width, height } = event.nativeEvent.layout;
    setSize({ width, height });
  }, []);
  return [size, onLayout];
};

/**
 * Report the focused stage's anchor (grid pixels) whenever the focus moves --
 * not on mount and not on a re-measure, so a reader's own scrolling is never
 * undone by a layout pass.
 */
const useFocusAnchor = (
  focusedStage: number,
  anchors: StageAnchors,
  grid: GridSize,
  onFocusAnchor: (_anchorY: number, _halfExtent: number) => void,
): void => {
  const reportedRef = useRef(focusedStage);
  useEffect(() => {
    if (reportedRef.current === focusedStage) return;
    reportedRef.current = focusedStage;
    const anchorY = (anchors[focusedStage] ?? nominalAnchorY(focusedStage)) * grid.height;
    onFocusAnchor(anchorY, lensFrame(grid.width, grid.height).height / 2);
  }, [focusedStage, anchors, grid, onFocusAnchor]);
};

/** One frame: how often the scroller reports where it is, for the focus follow. */
const SCROLL_EVENT_THROTTLE_MS = 16;

/** The Map scroller's wiring: its ref, its measured extents, and the lens hold. */
interface MapScroll {
  scrollRef: React.RefObject<ScrollView | null>;
  scrollEnabled: boolean;
  /** The scroller's own measured height; zero until its first layout. */
  viewportHeight: number;
  onLayout: (_event: LayoutChangeEvent) => void;
  onContentSizeChange: (_width: number, _height: number) => void;
  onScroll: (_event: NativeSyntheticEvent<NativeScrollEvent>) => void;
  onLensDragActiveChange: (_active: boolean) => void;
  onFocusAnchor: (_anchorY: number, _halfExtent: number) => void;
}

/**
 * Own the Map's scroller (#2657): it stands still while a finger holds the
 * lens, so the grid never slides under the drag, and follows the lens when the
 * focus glides to a stage the window cannot show.
 */
const useMapScroll = (): MapScroll => {
  const scrollRef = useRef<ScrollView>(null);
  const viewportHeight = useRef(0);
  const contentHeight = useRef(0);
  const scrollY = useRef(0);
  const [lensHeld, setLensHeld] = useState(false);
  // The viewport is kept twice on purpose: the ref feeds the focus scroll
  // without a re-render, and the state re-renders the grid's floor (#3950).
  const [measuredViewport, setMeasuredViewport] = useState(0);
  const onLayout = useCallback((event: LayoutChangeEvent) => {
    viewportHeight.current = event.nativeEvent.layout.height;
    setMeasuredViewport(event.nativeEvent.layout.height);
  }, []);
  const onContentSizeChange = useCallback((_width: number, height: number) => {
    contentHeight.current = height;
  }, []);
  const onScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollY.current = event.nativeEvent.contentOffset.y;
  }, []);
  const onFocusAnchor = useCallback((anchorY: number, halfExtent: number) => {
    const y = focusScrollOffset({
      anchorY,
      halfExtent,
      scrollY: scrollY.current,
      viewportHeight: viewportHeight.current,
      contentHeight: contentHeight.current,
    });
    if (y !== null) scrollRef.current?.scrollTo({ y, animated: true });
  }, []);
  return {
    scrollRef,
    scrollEnabled: !lensHeld,
    viewportHeight: measuredViewport,
    onLayout,
    onContentSizeChange,
    onScroll,
    onLensDragActiveChange: setLensHeld,
    onFocusAnchor,
  };
};

/**
 * Resolve the lens caption from loaded StageData so the pill's title +
 * subtitle reflect the stage under the glass, live as it drags.
 */
const useCaptionForStage = (lookup: StageLookup): ((_stageNumber: number) => LensCaption) =>
  useCallback(
    (stageNumber: number): LensCaption => lensCaption(lookup[stageNumber], stageNumber),
    [lookup],
  );

/** Share the loaded title stages' watermarks with every title cell beneath. */
const WatermarkLinesProvider = ({
  lookup,
  children,
}: {
  lookup: StageLookup;
  children: React.ReactNode;
}): React.JSX.Element => {
  const lines = useMemo(() => mapWatermarkLines(lookup), [lookup]);
  return <WatermarkLinesContext.Provider value={lines}>{children}</WatermarkLinesContext.Provider>;
};

/** Smallest measured grid extent the lens can meaningfully float over. */
const MIN_LENS_GRID_EXTENT = 1;

const MapGrid = ({
  lookup,
  fullnessByStage,
  currentStage,
  focusedStage,
  onSelectStage,
  onSettleStage,
  onOpenStage,
  onLensDragActiveChange,
  onFocusAnchor,
}: MapGridProps): React.JSX.Element => {
  const [size, onLayout] = useGridSize();
  const { anchors, onRowLayout, onCellLayout } = useStageAnchors(size.height);
  useFocusAnchor(focusedStage, anchors, size, onFocusAnchor);
  const lensReady = size.width >= MIN_LENS_GRID_EXTENT && size.height >= MIN_LENS_GRID_EXTENT;
  const captionForStage = useCaptionForStage(lookup);
  return (
    <WatermarkLinesProvider lookup={lookup}>
      <View style={styles.grid} testID="map-grid" onLayout={onLayout}>
        <WaveOverlay width={size.width} height={size.height} anchors={anchors} />
        {MAP_ROWS.map((row, index) => (
          <MapRowView
            key={row.stageNumbers.join('-')}
            row={row}
            rowIndex={index}
            lookup={lookup}
            fullnessByStage={fullnessByStage}
            currentStage={currentStage}
            onPress={onSelectStage}
            onRowLayout={onRowLayout}
            onCellLayout={onCellLayout}
          />
        ))}
        {lensReady ? (
          <MagnifierLens
            gridWidth={size.width}
            gridHeight={size.height}
            anchors={anchors}
            focusedStage={focusedStage}
            currentStage={currentStage}
            captionForStage={captionForStage}
            onSettleStage={onSettleStage}
            onOpenStage={onOpenStage}
            onDragActiveChange={onLensDragActiveChange}
          />
        ) : null}
      </View>
    </WatermarkLinesProvider>
  );
};

// --- Main component ---

type NavTarget = 'Practice' | 'Course' | 'Journal';

/**
 * Build the stage-detail action navigator. Closes the modal first, then routes
 * after interactions settle; a ref guards against double-taps mid-transition.
 */
const useStageNavigation = (onBeforeNavigate: () => void) => {
  const navigation = useAppNavigation();
  const navigatingRef = useRef(false);
  return useCallback(
    (screen: NavTarget, stage: StageData) => {
      if (navigatingRef.current) return;
      navigatingRef.current = true;
      onBeforeNavigate();
      InteractionManager.runAfterInteractions(() => {
        if (screen === 'Journal') {
          navigation.navigate('Journal');
        } else {
          navigation.navigate(screen, { stageNumber: stage.stageNumber });
        }
        navigatingRef.current = false;
      });
    },
    [navigation, onBeforeNavigate],
  );
};

/** The magnifier-lens focus state + the tap semantics it drives. */
interface LensFocus {
  focusedStage: number;
  setFocusedStage: (_stageNumber: number) => void;
  /** Stage tap: glide the lens there, or open the modal if already focused. */
  handleSelectStage: (_stage: StageData) => void;
  /** Lens tap: open the focused stage's modal. */
  handleOpenStage: (_stageNumber: number) => void;
}

/**
 * Own where the magnifier lens rests. It seeds on the live stage, glides
 * wherever the user sends it (stage taps, lens drags), and comes home when
 * the live stage actually advances (a new week, a new cycle) — but never on
 * mount, so a user-directed glide is not undone. Tapping the stage the lens
 * already rests on opens its detail modal — the same read the lens's own tap
 * gives.
 */
const useLensFocus = (
  currentStage: number,
  lookup: StageLookup,
  openStage: (_stage: StageData) => void,
): LensFocus => {
  const [focusedStage, setFocusedStage] = useState<number>(currentStage);
  const prevCurrentStageRef = useRef(currentStage);

  useEffect(() => {
    if (prevCurrentStageRef.current !== currentStage) setFocusedStage(currentStage);
    prevCurrentStageRef.current = currentStage;
  }, [currentStage]);

  const handleSelectStage = useCallback(
    (stage: StageData) => {
      if (stage.stageNumber === focusedStage) {
        openStage(stage);
        return;
      }
      setFocusedStage(stage.stageNumber);
    },
    [focusedStage, openStage],
  );

  const handleOpenStage = useCallback(
    (stageNumber: number) => {
      const stage = lookup[stageNumber];
      if (stage) openStage(stage);
    },
    [lookup, openStage],
  );

  return { focusedStage, setFocusedStage, handleSelectStage, handleOpenStage };
};

interface CompletionCelebration {
  active: boolean;
  message: string;
  dismiss: () => void;
}

/**
 * Watch for a newly-completed stage and surface a celebration naming the stage
 * that just unlocked. The first render seeds the baseline (no celebration on
 * mount); thereafter a rise in the highest-completed stage fires once.
 */
/**
 * What the banner says for a completion that has just landed.
 *
 * The terminal stage has no successor, so naming one is a false claim made at
 * the very moment the Begin Again block appears beside it saying the arc is
 * whole. It reads as the end of the arc instead, in that block's own words.
 */
const completionMessage = (completed: number, lookup: StageLookup): string => {
  if (completed >= STAGE_COUNT) return BEGIN_AGAIN_COPY.celebration;
  const next = lookup[completed + 1];
  return `${next ? next.title : 'The next stage'} is open to you now`;
};

const useStageCompletionCelebration = (
  stages: readonly StageData[],
  lookup: StageLookup,
): CompletionCelebration => {
  const completed = highestCompletedStage(stages);
  const prevCompletedRef = useRef<number | null>(null);
  const [active, setActive] = useState(false);
  const [message, setMessage] = useState('');

  useEffect(() => {
    const prev = prevCompletedRef.current;
    prevCompletedRef.current = completed;
    if (prev === null || completed <= prev) return;
    setMessage(completionMessage(completed, lookup));
    setActive(true);
  }, [completed, lookup]);

  const dismiss = useCallback(() => setActive(false), []);
  return { active, message, dismiss };
};

const CelebrationBanner = ({
  active,
  message,
  onDismiss,
}: {
  active: boolean;
  message: string;
  onDismiss: () => void;
}): React.JSX.Element | null => {
  if (!active) return null;
  return (
    <Celebration active={active} onDismiss={onDismiss} testID="stage-celebration">
      <View style={styles.celebrationBanner}>
        <Text style={styles.celebrationText}>{message}</Text>
      </View>
    </Celebration>
  );
};

interface MapScreenDrawerProps {
  drawer: ScreenDrawerState;
  lookup: StageLookup;
  currentStage: number;
  cycleNumber: number;
  onSelectStage: (_stageNumber: number) => void;
}

/** The Map header drawer: a stage legend whose row tap glides the lens there. */
const MapScreenDrawer = ({
  drawer,
  lookup,
  currentStage,
  cycleNumber,
  onSelectStage,
}: MapScreenDrawerProps): React.JSX.Element => (
  <ScreenDrawer visible={drawer.isOpen} onClose={drawer.close} screenName="Map" title="Map">
    <DrawerNavSection currentScreen="Map" onNavigate={drawer.close} />
    <ProgressDoor onOpen={drawer.close}>
      {/* The Return, chosen on purpose, under Stats and progress (#3950). */}
      <MapReturnEntry />
    </ProgressDoor>
    <MapDrawer
      lookup={lookup}
      currentStage={currentStage}
      cycleNumber={cycleNumber}
      onSelectStage={onSelectStage}
    />
  </ScreenDrawer>
);

interface MapContentProps {
  drawer: ScreenDrawerState;
  onDrawerSelectStage: (_stageNumber: number) => void;
  lookup: StageLookup;
  fullnessByStage: FullnessLookup;
  currentStage: number;
  focusedStage: number;
  cycleNumber: number;
  showBeginAgain: boolean;
  beginning: boolean;
  showRefreshError: boolean;
  activeStage: StageData | null;
  celebration: CompletionCelebration;
  onRefresh: () => void;
  onBeginAgain: () => void;
  onSelectStage: (_stage: StageData) => void;
  onSettleStage: (_stageNumber: number) => void;
  onOpenStage: (_stageNumber: number) => void;
  onCloseModal: () => void;
  onNavigate: (_screen: NavTarget, _stage: StageData) => void;
}

/**
 * The grid, the Return entry and Begin again, in the Map's one scroller: they scroll together
 * once the bands reach their content; while they fit, the content fills the
 * viewport and nothing moves.
 */
const MapScrollBody = ({
  scroll,
  ...props
}: MapContentProps & { scroll: MapScroll }): React.JSX.Element => (
  <ScrollView
    testID="map-scroll"
    ref={scroll.scrollRef}
    style={styles.gridScroll}
    contentContainerStyle={styles.gridScrollContent}
    showsVerticalScrollIndicator={false}
    // An iOS overscroll bounce can cancel the lens's JS responder drag.
    alwaysBounceVertical={false}
    bounces={false}
    scrollEnabled={scroll.scrollEnabled}
    onLayout={scroll.onLayout}
    onContentSizeChange={scroll.onContentSizeChange}
    onScroll={scroll.onScroll}
    scrollEventThrottle={SCROLL_EVENT_THROTTLE_MS}
  >
    {/* Held to the viewport, the grid lays out at full height whatever follows
        it. Begin again is the exception: the finished Map keeps it in view. */}
    <View
      style={[
        styles.gridFrame,
        props.showBeginAgain ? undefined : { minHeight: scroll.viewportHeight },
      ]}
      testID="map-grid-frame"
    >
      <MapGrid
        lookup={props.lookup}
        fullnessByStage={props.fullnessByStage}
        currentStage={props.currentStage}
        focusedStage={props.focusedStage}
        onSelectStage={props.onSelectStage}
        onSettleStage={props.onSettleStage}
        onOpenStage={props.onOpenStage}
        onLensDragActiveChange={scroll.onLensDragActiveChange}
        onFocusAnchor={scroll.onFocusAnchor}
      />
    </View>
    {props.showBeginAgain ? (
      <BeginAgainBlock onBeginAgain={props.onBeginAgain} beginning={props.beginning} />
    ) : null}
  </ScrollView>
);

/** The rendered Map: spiral grid + magnifier lens + banners + stage modal. */
const MapContent = (props: MapContentProps): React.JSX.Element => {
  const scroll = useMapScroll();
  return <MapContentView {...props} scroll={scroll} />;
};

const MapContentView = ({
  scroll,
  ...props
}: MapContentProps & { scroll: MapScroll }): React.JSX.Element => (
  <View style={styles.container}>
    {/* The parchment backdrop stays full-bleed; only the spiral content caps. */}
    <MapBackdrop />
    <ContentContainer fill>
      <JourneyHeader currentStage={props.currentStage} cycleNumber={props.cycleNumber} />
      <MapScrollBody {...props} scroll={scroll} />
      {props.showRefreshError && <MapRefreshErrorBanner onRetry={props.onRefresh} />}
      <CelebrationBanner
        active={props.celebration.active}
        message={props.celebration.message}
        onDismiss={props.celebration.dismiss}
      />
      <StageDetailModal
        activeStage={props.activeStage}
        onClose={props.onCloseModal}
        onNavigate={props.onNavigate}
      />
      <MapScreenDrawer
        drawer={props.drawer}
        lookup={props.lookup}
        currentStage={props.currentStage}
        cycleNumber={props.cycleNumber}
        onSelectStage={props.onDrawerSelectStage}
      />
    </ContentContainer>
  </View>
);

/** Map header drawer: a row tap closes it, glides the lens, and opens the modal. */
const useMapDrawer = (
  lens: LensFocus,
): { drawer: ScreenDrawerState; onDrawerSelectStage: (_stageNumber: number) => void } => {
  const drawer = useScreenDrawer('Map');
  // A drawer row tap closes the drawer, glides the magnifier lens to the tapped
  // stage, and opens that stage's detail modal (falling back to glide-only when
  // the stage isn't loaded yet, since handleOpenStage no-ops on a missing stage).
  const onDrawerSelectStage = useCallback(
    (stageNumber: number) => {
      drawer.close();
      lens.setFocusedStage(stageNumber);
      lens.handleOpenStage(stageNumber);
    },
    [drawer, lens],
  );
  return { drawer, onDrawerSelectStage };
};

/** Read the Map-relevant slices of the stage store in one place. */
const useMapStageStore = () => ({
  stages: useStageStore(selectStages),
  loading: useStageStore(selectStagesLoading),
  error: useStageStore(selectStagesError),
  hasAttempted: useStageStore(selectStagesAttempted),
  storeCurrentStage: useStageStore(selectCurrentStage),
  cycleNumber: useStageStore(selectCycleNumber),
});

const MapScreen = (): React.JSX.Element => {
  const { stages, loading, error, hasAttempted, storeCurrentStage, cycleNumber } =
    useMapStageStore();
  // Prefer the locally anchored calendar; the server's stage stands when there is no anchor.
  const currentStage = useDerivedCurrentStage(storeCurrentStage);
  // Additive overlay: a failed/loading read leaves the map empty so every Aspect reads thin.
  const { fullnessByStage } = useWheelBalance();
  const [activeStage, setActiveStage] = useState<StageData | null>(null);
  const { beginning, handleBeginAgain } = useBeginAgainGuard();

  // Resolve each row's stage numbers to their loaded StageData once per change.
  const lookup = useMemo<StageLookup>(
    () => Object.fromEntries(stages.map((stage) => [stage.stageNumber, stage])),
    [stages],
  );

  // One automatic attempt per session: a load that fails — or succeeds with an
  // empty list — lands back on this guard's shape, so only the store's recorded
  // attempt stops it re-firing. Every later attempt is user-initiated; the
  // store's logout ``reset`` clears the flag and re-arms the cold start.
  useEffect(() => {
    if (stages.length === 0 && !loading && !error && !hasAttempted) {
      void stageService.loadStages();
    }
  }, [stages.length, loading, error, hasAttempted]);

  const handleRefresh = useCallback(() => void stageService.loadStages(), []);
  const handleCloseModal = useCallback(() => setActiveStage(null), []);
  const handleNavigate = useStageNavigation(handleCloseModal);
  const celebration = useStageCompletionCelebration(stages, lookup);
  const lens = useLensFocus(currentStage, lookup, setActiveStage);
  const { drawer, onDrawerSelectStage } = useMapDrawer(lens);

  if (loading && stages.length === 0) return <MapLoading onRetry={handleRefresh} />;
  if (error && stages.length === 0) return <MapError message={error} onRetry={handleRefresh} />;
  if (hasAttempted && stages.length === 0) return <MapEmpty onRetry={handleRefresh} />;

  return (
    <MapContent
      drawer={drawer}
      onDrawerSelectStage={onDrawerSelectStage}
      lookup={lookup}
      fullnessByStage={fullnessByStage}
      currentStage={currentStage}
      focusedStage={lens.focusedStage}
      cycleNumber={cycleNumber}
      showBeginAgain={isEndOfCycle(lookup, currentStage)}
      beginning={beginning}
      showRefreshError={!!error && stages.length > 0}
      activeStage={activeStage}
      celebration={celebration}
      onRefresh={handleRefresh}
      onBeginAgain={handleBeginAgain}
      onSelectStage={lens.handleSelectStage}
      onSettleStage={lens.setFocusedStage}
      onOpenStage={lens.handleOpenStage}
      onCloseModal={handleCloseModal}
      onNavigate={handleNavigate}
    />
  );
};

export default MapScreen;
