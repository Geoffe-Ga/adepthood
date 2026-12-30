import { CalendarDays, Lock } from 'lucide-react-native';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Animated, Easing, Text, TouchableOpacity, View, type DimensionValue } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { decorativeHidden } from '../../components/a11yHidden';
import {
  colors,
  ink,
  SPACING,
  STAGE_COLORS,
  spacing,
  surface,
  tileDensity,
  touchTarget,
} from '../../design/tokens';
import useResponsive from '../../design/useResponsive';
import { DEFAULT_TIMEZONE } from '../../utils/dateUtils';
import { useDayKey } from '../../utils/dayRollover';

import ConfirmDialog from './components/ConfirmDialog';
import { MAX_HABITS } from './constants';
import { TIER_LABELS, type TierType } from './goalMarker';
import { habitGridType, type HabitGridType } from './habitGridType';
import type { HabitTileProps, Goal, Habit } from './Habits.types';
import {
  getProgressPercentage,
  clampPercentage,
  formatStreakAdjective,
  getGoalTarget,
  getGoalTier,
  getMarkerPositions,
  getProgressBarColor,
  isGoalAchieved,
  periodOf,
  streakPeriodKind,
  type HabitPeriodKind,
  unitsInCurrentPeriod,
} from './HabitUtils';
import { useStarFill, type StarFillControls } from './hooks/useStarFill';
import { useStarHoldPress, type StarHoldPress } from './hooks/useStarHoldPress';
import { longPressGestureStyle } from './longPressGestureStyle';
import { STAR_LONG_PRESS_MS } from './starFill';
import {
  TierMarkerOverlay,
  type MarkerInteraction,
  type TierMarkerSpec,
} from './TierMarkerOverlay';

/** A tile that is not wired to log units keeps the star as a tooltip-only touch target. */
const NOOP_LOG_UNIT: NonNullable<HabitTileProps['onLogUnit']> = () => {};

/** The Glance chip's second clause once a goal tier is met this period (#3526). */
const KEPT_COPY: Record<HabitPeriodKind, string> = {
  day: 'Kept today',
  week: 'Kept this week',
  month: 'Kept this month',
};

/** Lucide glyph size for the tile's Story door. */
const STORY_GLYPH_SIZE = 20;

/** Marker star size: tracks the bar's nominal thickness (spacing(2)) so it reads as a sitting marker. */
const markerStarSize = (scale: number): number => spacing(2, scale);

/** Round to at most two decimals and drop trailing zeros so the fraction reads cleanly. */
const formatAmount = (value: number): string => String(Math.round(value * 100) / 100);

const formatGoalTooltip = (goal: Goal, habit: Habit, tz: string): string => {
  const label = TIER_LABELS[goal.tier];
  const progress = unitsInCurrentPeriod(habit, goal, tz);
  // The tooltip reads from the same account-local period and target as the
  // marker, bar, and achievement state, so every surface shows one fraction.
  const target = getGoalTarget(goal);
  return `${label}: ${formatAmount(progress)}/${formatAmount(target)} ${goal.target_unit}`;
};

interface HabitHeaderProps {
  habit: Habit;
  stageColor: string;
  achievedTextColor: string;
  scale: number;
  gridType: HabitGridType;
  streakText: string;
  hasCompletedGoal: boolean;
  iconInline: boolean;
  streakStacked: boolean;
  onIconPress?: () => void;
  onStoryPress?: () => void;
}

const getStreakStyle = (
  hasCompleted: boolean,
  stageColor: string,
  achievedTextColor: string,
  scale: number,
) =>
  hasCompleted
    ? {
        backgroundColor: stageColor,
        color: achievedTextColor,
        paddingHorizontal: spacing(0.5, scale),
        borderRadius: spacing(0.5, scale),
      }
    : {};

// Softened from default black to a darkish grey so the habit name reads
// calmer / less abrasive against the tile.
const HABIT_TEXT_COLOR = colors.text.secondaryAccessible;

const nameStyle = (fontSize: number) => ({
  fontSize,
  fontWeight: '700' as const,
  textTransform: 'uppercase' as const,
  color: HABIT_TEXT_COLOR,
});

/** Beside the streak, the name takes the row's remaining width. */
const NAME_IN_ROW = { flex: 1 as const };
/** Under the name, the streak hugs its own text instead of stretching the column. */
const STREAK_UNDER_NAME = { alignSelf: 'flex-start' as const };

const StreakText = ({
  streakText,
  streakStyle,
  fontSize,
  underName,
}: {
  streakText: string;
  streakStyle: object;
  fontSize: number;
  underName: boolean;
}) => (
  <Text
    testID="habit-streak"
    style={[
      {
        fontSize,
        textTransform: 'uppercase' as const,
        color: HABIT_TEXT_COLOR,
      },
      streakStyle,
      underName && STREAK_UNDER_NAME,
    ]}
  >
    {streakText}
  </Text>
);

interface NameAndStreakProps {
  name: string;
  streakText: string;
  streakStyle: object;
  gridType: HabitGridType;
  stacked: boolean;
}

/**
 * The tile's name and streak (#2961). On a tile too narrow to carry both on
 * one row -- the achieved-today badge alone needs ~190px there -- the streak
 * moves to its own line under the name. That is a layout decision, not a flex
 * negotiation, so it holds the same on web and native: native Text does not
 * shrink, so a badge beside the name would squeeze a long single-word name
 * into a mid-word break, and on web the badge itself wraps.
 */
const NameAndStreak = ({ name, streakText, streakStyle, gridType, stacked }: NameAndStreakProps) =>
  stacked ? (
    <View testID="habit-name-stack" style={NAME_IN_ROW}>
      <Text style={nameStyle(gridType.name)}>{name}</Text>
      <StreakText
        streakText={streakText}
        streakStyle={streakStyle}
        fontSize={gridType.streak}
        underName
      />
    </View>
  ) : (
    <>
      <Text style={[NAME_IN_ROW, nameStyle(gridType.name)]}>{name}</Text>
      <StreakText
        streakText={streakText}
        streakStyle={streakStyle}
        fontSize={gridType.streak}
        underName={false}
      />
    </>
  );

const HeaderRow = ({
  children,
  ...props
}: Omit<NameAndStreakProps, 'stacked'> & { children?: React.ReactNode }) => (
  <View testID="habit-header" style={{ flexDirection: 'row', alignItems: 'center' }}>
    <NameAndStreak {...props} stacked={false} />
    {children}
  </View>
);

/** The habit's emoji, tappable to change it. */
const HabitIconButton = ({
  icon,
  fontSize,
  onPress,
  style,
}: {
  icon: string;
  fontSize: number;
  onPress?: () => void;
  style?: object;
}) => (
  <TouchableOpacity onPress={onPress} testID="habit-icon" style={style}>
    <Text style={{ fontSize }}>{icon}</Text>
  </TouchableOpacity>
);

const STORY_GLYPH_STYLE = {
  minWidth: touchTarget.minimum,
  minHeight: touchTarget.minimum,
  alignItems: 'center' as const,
  justifyContent: 'center' as const,
};

/** The tile's one-tap door to its Story sheet (#3526); absent when nothing opens it. */
const StoryGlyph = ({ name, onPress }: { name: string; onPress?: () => void }) =>
  onPress ? (
    <TouchableOpacity
      testID="habit-story-glyph"
      accessibilityRole="button"
      accessibilityLabel="Story"
      accessibilityHint={`Opens the story of ${name}`}
      onPress={onPress}
      style={STORY_GLYPH_STYLE}
    >
      <CalendarDays size={STORY_GLYPH_SIZE} color={ink.soft} {...decorativeHidden()} />
    </TouchableOpacity>
  ) : null;

/** Icon, name and run on one row: the phone and narrow-tile header. */
const InlineHeader = ({
  habit,
  scale,
  gridType,
  streakText,
  streakStyle,
  streakStacked,
  onIconPress,
  onStoryPress,
}: Pick<
  HabitHeaderProps,
  'habit' | 'scale' | 'gridType' | 'streakText' | 'streakStacked' | 'onIconPress' | 'onStoryPress'
> & { streakStyle: object }) => (
  <View testID="habit-header" style={{ flexDirection: 'row', alignItems: 'center' }}>
    <HabitIconButton
      icon={habit.icon}
      fontSize={gridType.iconInline}
      onPress={onIconPress}
      style={{ marginRight: spacing(1, scale) }}
    />
    <NameAndStreak
      name={habit.name}
      streakText={streakText}
      streakStyle={streakStyle}
      gridType={gridType}
      stacked={streakStacked}
    />
    <StoryGlyph name={habit.name} onPress={onStoryPress} />
  </View>
);

const HabitHeader = ({
  habit,
  stageColor,
  achievedTextColor,
  scale,
  gridType,
  streakText,
  hasCompletedGoal,
  iconInline,
  streakStacked,
  onIconPress,
  onStoryPress,
}: HabitHeaderProps) => {
  const streakStyle = getStreakStyle(hasCompletedGoal, stageColor, achievedTextColor, scale);

  if (iconInline) {
    return (
      <InlineHeader
        habit={habit}
        scale={scale}
        gridType={gridType}
        streakText={streakText}
        streakStyle={streakStyle}
        streakStacked={streakStacked}
        onIconPress={onIconPress}
        onStoryPress={onStoryPress}
      />
    );
  }

  return (
    <>
      <View
        testID="habit-icon-top"
        style={{ alignItems: 'center', marginBottom: spacing(1, scale) }}
      >
        <HabitIconButton icon={habit.icon} fontSize={gridType.iconStacked} onPress={onIconPress} />
      </View>
      <HeaderRow
        name={habit.name}
        streakText={streakText}
        streakStyle={streakStyle}
        gridType={gridType}
      >
        <StoryGlyph name={habit.name} onPress={onStoryPress} />
      </HeaderRow>
    </>
  );
};

/** Tile border thickness so the aptitude/stage color reads clearly at a glance. */
export const TILE_BORDER_WIDTH = 3;

// Empirical vertical budget reserved for the screen chrome the hook cannot
// measure directly: the top action bar, the SafeAreaView container padding, a
// footer/pagination allowance, and one grid gutter. Kept flat so the hook stays
// A-grade.
//
// It is a density heuristic, not a fit guarantee, and it does not claim to be
// one. `e2e/habits-viewport.browser.e2e.test.ts` measures a full page of ten
// habits in a real browser: the grid's content overruns its box by 147px at
// 1280x720 (more than one 127px row) and by 129px at 390x844. Shrinking the
// reserve does not close that gap either -- a run with the reserve driven up
// until `tileMinHeight` clamped to `touchTarget.minimum` still measured 638px
// of content in a 496px box, because at desktop widths it is the tile's own
// intrinsic height (~116px in the icon-above-name layout) that binds, not this
// number. The remainder falls to the FlatList scroll, which is how a full page
// is read at these viewports rather than a degrade at the margin.
const habitGridChrome = (scale: number, gridGutter: number): number =>
  2 * spacing(1, scale) + spacing(3, scale) + 2 * spacing(1, scale) + SPACING.sm + gridGutter;

/** The width a row carries without the Story glyph (#2961): badge, name, icon, padding. */
const SINGLE_ROW_TEXT_WIDTH = 380;

/**
 * Below this tile width the streak sits under the name rather than beside it
 * (#2961). On the type ramp the run badge needs up to ~190px and a long
 * single-word name ~120px, plus the inline icon and the tile's own border and
 * padding: that much fits from about 380px. The Story glyph (#3526) adds one
 * touch target to the row, so phones up to 390px stack and wider tiles keep
 * the single row. Measured by the `e2e/habits-viewport.browser.e2e.test.ts`
 * passes at 320x568, 360x640 and 390x844.
 */
export const STACKED_STREAK_MAX_TILE_WIDTH = SINGLE_ROW_TEXT_WIDTH + touchTarget.minimum;

export const useTileLayout = () => {
  const { width, contentWidth, height, columns, scale, gridGutter } = useResponsive();
  const insets = useSafeAreaInsets();
  const rows = columns === 2 ? MAX_HABITS / columns : MAX_HABITS;
  const chrome = habitGridChrome(scale, gridGutter);
  const bottomBarReserve = insets.bottom;
  const availableHeight = height - insets.top - bottomBarReserve - chrome;
  const rowPitch = availableHeight / rows;
  // Floor to whole pixels so the reserved stack never rounds above the viewport.
  const tileMinHeight = Math.max(touchTarget.minimum, Math.floor(rowPitch - gridGutter));
  // Size tiles off the content-capped width so a wide viewport lays them out at
  // the same measure the shared ContentContainer renders the grid at, rather
  // than off the raw (uncapped) window width.
  const tileWidth = contentWidth / columns;
  const iconInline = columns === 1 || tileWidth < 400;
  const streakStacked = iconInline && tileWidth < STACKED_STREAK_MAX_TILE_WIDTH;
  // Text follows the viewport width alone (the type ramp), not the layout scale.
  const gridType = useMemo(() => habitGridType(width), [width]);
  return { columns, scale, gridGutter, tileMinHeight, iconInline, streakStacked, gridType };
};

/** A tile marker spec carries its resolved `Goal` for tooltip formatting. */
interface TileMarkerSpec extends TierMarkerSpec {
  goal: Goal;
}

/** Tile tooltip body: the tier progress line, set on the grid's type ramp. */
const TileTooltipText = ({
  goal,
  habit,
  tz,
  fontSize,
}: {
  goal: Goal;
  habit: Habit;
  tz: string;
  fontSize: number;
}) => (
  <Text
    style={{
      fontSize,
      color: '#333',
      fontFamily: 'serif',
      fontStyle: 'italic',
      letterSpacing: 0.5,
    }}
  >
    {formatGoalTooltip(goal, habit, tz)}
  </Text>
);

/** A quick tap on any marker reveals its tier-progress tooltip; no fill is armed. */
const tooltipOnlyInteraction = (
  tier: TierType,
  setTooltip: (_v: TierType | null) => void,
): MarkerInteraction => ({
  Wrapper: TouchableOpacity,
  interactionProps: {
    onPressIn: () => setTooltip(tier),
    onPressOut: () => setTooltip(null),
  },
});

/**
 * A logging tile mirrors the goal modal's star behavior: a quick tap still shows
 * the tooltip, but holding past the shared long-press delay arms the fill sweep
 * toward that star and logs its delta on arrival; an early release reverts.
 */
const fillMarkerInteraction = (
  marker: TileMarkerSpec,
  habit: Habit,
  tz: string,
  setTooltip: (_v: TierType | null) => void,
  starFill: StarFillControls,
): MarkerInteraction => {
  const { tier, goal } = marker;
  const walksBack = unitsInCurrentPeriod(habit, goal, tz) > getGoalTarget(goal);
  const hint = walksBack
    ? `Hold to walk back to your ${TIER_LABELS[tier]} target.`
    : `Hold to log your ${TIER_LABELS[tier]} for today.`;
  return {
    Wrapper: TouchableOpacity,
    interactionProps: {
      onPressIn: () => setTooltip(tier),
      onPressOut: () => {
        setTooltip(null);
        starFill.release();
      },
      onLongPress: () => starFill.begin(tier),
      delayLongPress: STAR_LONG_PRESS_MS,
      accessibilityRole: 'button',
      accessibilityLabel: TIER_LABELS[tier],
      accessibilityHint: hint,
    },
    webHint: { id: `habit-${habit.id}-${tier}-hold-hint`, text: hint },
  };
};

/**
 * Stars only arm the fill when the tile is actually wired to log units; without
 * a real `onLogUnit` the marker stays tooltip-only so it never silently sweeps
 * toward a no-op.
 */
const tileMarkerInteraction = (
  marker: TileMarkerSpec,
  habit: Habit,
  tz: string,
  setTooltip: (_v: TierType | null) => void,
  starFill: StarFillControls,
  hasLogUnit: boolean,
): MarkerInteraction =>
  hasLogUnit
    ? fillMarkerInteraction(marker, habit, tz, setTooltip, starFill)
    : tooltipOnlyInteraction(marker.tier, setTooltip);

/** The bar's own fill, plus everything its tier-star overlay needs. */
interface ProgressBarProps extends TileMarkerLayerProps {
  progressPercentage: number;
  progressBarColor: string;
}

const COLOR_TRANSITION_MS = 400;

const useColorTransition = (color: string) => {
  const fadeAnim = useRef(new Animated.Value(1)).current;
  const prevColorRef = useRef(color);

  useEffect(() => {
    if (prevColorRef.current !== color) {
      fadeAnim.setValue(0);
      Animated.timing(fadeAnim, {
        toValue: 1,
        duration: COLOR_TRANSITION_MS,
        easing: Easing.linear,
        useNativeDriver: false,
      }).start(() => {
        prevColorRef.current = color;
      });
    }
  }, [color, fadeAnim]);

  return { fadeAnim, prevColor: prevColorRef.current };
};

interface AnimatedFillProps {
  width: DimensionValue;
  color: string;
  prevColor: string;
  fadeAnim: Animated.Value;
  borderRadius: number;
}

const AnimatedFill = ({ width, color, prevColor, fadeAnim, borderRadius }: AnimatedFillProps) => (
  <>
    <View
      style={{
        position: 'absolute',
        height: '100%',
        width,
        backgroundColor: prevColor,
        borderRadius,
      }}
    />
    <Animated.View
      testID="progress-fill"
      style={{
        position: 'absolute',
        height: '100%',
        width,
        backgroundColor: color,
        borderRadius,
        opacity: fadeAnim,
      }}
    />
  </>
);

interface TileMarkerLayerProps {
  habit: Habit;
  tz: string;
  scale: number;
  tooltipFontSize: number;
  barHeight: number;
  markers: TileMarkerSpec[];
  tooltip: TierType | null;
  setTooltip: (_v: TierType | null) => void;
  starFill: StarFillControls;
  hasLogUnit: boolean;
}

/** The tier-star overlay that sits atop the tile bar, wired for tap-tooltip and long-press fill. */
const TileMarkerLayer = ({
  habit,
  tz,
  scale,
  tooltipFontSize,
  barHeight,
  markers,
  tooltip,
  setTooltip,
  starFill,
  hasLogUnit,
}: TileMarkerLayerProps) => (
  <TierMarkerOverlay<TileMarkerSpec>
    markers={markers}
    barHeight={barHeight}
    starSize={markerStarSize(scale)}
    tooltip={tooltip}
    setTooltip={setTooltip}
    markerTestIDPrefix="marker"
    tooltipTestIDPrefix="tooltip"
    renderTooltip={(m) => (
      <TileTooltipText goal={m.goal} habit={habit} tz={tz} fontSize={tooltipFontSize} />
    )}
    resolveInteraction={(m) =>
      tileMarkerInteraction(m, habit, tz, setTooltip, starFill, hasLogUnit)
    }
  />
);

const ProgressBar = ({
  progressPercentage,
  progressBarColor,
  ...markerLayer
}: ProgressBarProps) => {
  const { barHeight, scale } = markerLayer;
  const { fadeAnim, prevColor } = useColorTransition(progressBarColor);
  const borderR = barHeight / 2;

  return (
    <View style={{ marginTop: spacing(tileDensity.barGap, scale) }}>
      <View style={{ height: barHeight, position: 'relative' }}>
        <View
          style={{
            height: '100%',
            backgroundColor: '#eee',
            borderRadius: borderR,
            overflow: 'hidden',
          }}
        >
          <AnimatedFill
            width={`${progressPercentage}%`}
            color={progressBarColor}
            prevColor={prevColor}
            fadeAnim={fadeAnim}
            borderRadius={borderR}
          />
        </View>
        <TileMarkerLayer {...markerLayer} />
      </View>
    </View>
  );
};

const useHabitTileData = (habit: Habit, tz: string, stageColor: string) => {
  // Subscribes the tile to the user's day boundary. Every derivation below
  // buckets completions into "today" at call time, which is correct — but the
  // tile is memoised and none of its props change at midnight, so without this
  // it keeps yesterday's answer until a cold restart (#2764). The value itself
  // is not needed here; the subscription is.
  useDayKey(tz);

  const lowGoal = habit.goals.find((g) => g.tier === 'low');
  const clearGoal = habit.goals.find((g) => g.tier === 'clear');
  const stretchGoal = habit.goals.find((g) => g.tier === 'stretch');

  const { currentGoal, completedAllGoals } = getGoalTier(habit, tz);
  const progressPercentage = clampPercentage(getProgressPercentage(habit, currentGoal, tz));
  const periodProgress = unitsInCurrentPeriod(habit, stretchGoal ?? currentGoal, tz);
  const progressBarColor = getProgressBarColor(habit, tz, stageColor);
  const hasCompletedGoal = completedAllGoals || progressPercentage >= 100;
  const achievementPeriod = periodOf(stretchGoal ?? currentGoal).kind;

  const {
    low: lowMarker,
    clear: clearMarker,
    stretch: stretchMarker,
  } = getMarkerPositions(lowGoal, clearGoal, stretchGoal, periodProgress);

  // Each marker is visible whenever its tier's goal exists — the stretch marker is
  // no longer gated on ``hasCleared`` (that gate caused user-reported confusion).
  // ``met`` is only computed when the goal exists — an absent tier has no goal to achieve.
  const markers: TileMarkerSpec[] = [
    {
      goal: lowGoal!,
      tier: 'low',
      position: lowMarker,
      zIndex: 1,
      visible: !!lowGoal,
      met: lowGoal ? isGoalAchieved(lowGoal, habit, tz) : false,
    },
    {
      goal: clearGoal!,
      tier: 'clear',
      position: clearMarker,
      zIndex: 2,
      visible: !!clearGoal,
      met: clearGoal ? isGoalAchieved(clearGoal, habit, tz) : false,
    },
    {
      goal: stretchGoal!,
      tier: 'stretch',
      position: stretchMarker,
      zIndex: 3,
      visible: !!stretchGoal,
      met: stretchGoal ? isGoalAchieved(stretchGoal, habit, tz) : false,
    },
  ];

  return { progressPercentage, progressBarColor, hasCompletedGoal, achievementPeriod, markers };
};

const LOCKED_BACKGROUND = '#e8e8e8';
const LOCKED_OPACITY = 0.4;

// The server has already reconciled calendar eligibility into ``revealed``.
// If a row still reaches this branch it is a standing invitation (including a
// deliberate re-lock), never a client-side countdown that may unlock it again.
const getUnlockLabel = (habit: Habit): string => `Stage ${habit.stage} · Locked`;

interface LockedTileProps {
  habit: Habit;
  stageColor: string;
  scale: number;
  gridType: HabitGridType;
  gridGutter: number;
  tileMinHeight: number;
  onUnlockHabit?: (_habitId: number) => void;
}

const buildTileStyle = (
  stageColor: string,
  scale: number,
  gridGutter: number,
  tileMinHeight: number,
  overlay: { backgroundColor: string; opacity?: number },
) => ({
  flex: 1 as const,
  borderWidth: TILE_BORDER_WIDTH,
  borderColor: stageColor,
  paddingVertical: spacing(tileDensity.paddingV, scale),
  paddingHorizontal: spacing(1, scale),
  margin: gridGutter / 2,
  minHeight: tileMinHeight,
  borderRadius: spacing(1, scale),
  ...overlay,
  ...longPressGestureStyle,
});

const getLockedTileStyle = (
  stageColor: string,
  scale: number,
  gridGutter: number,
  tileMinHeight: number,
) =>
  buildTileStyle(stageColor, scale, gridGutter, tileMinHeight, {
    backgroundColor: LOCKED_BACKGROUND,
    opacity: LOCKED_OPACITY,
  });

const LOCKED_NAME_STYLE = {
  flex: 1 as const,
  fontWeight: '700' as const,
  textTransform: 'uppercase' as const,
  color: '#999',
};

const LockedTileButton = ({
  habit,
  stageColor,
  scale,
  gridType,
  gridGutter,
  tileMinHeight,
  onUnlock,
}: Omit<LockedTileProps, 'onUnlockHabit'> & { onUnlock?: () => void }) => (
  <TouchableOpacity
    testID="habit-tile"
    accessibilityLabel={`${habit.name} locked`}
    // A locked tile's only affordance is the unlock invitation — both a tap and
    // a long-press open the same confirm dialog. No goal editor / stats behind it.
    onPress={onUnlock}
    onLongPress={onUnlock}
    style={getLockedTileStyle(stageColor, scale, gridGutter, tileMinHeight)}
  >
    <View testID="habit-header" style={{ flexDirection: 'row', alignItems: 'center' }}>
      <View style={{ marginRight: spacing(1, scale) }}>
        <Lock
          {...decorativeHidden()}
          color={LOCKED_NAME_STYLE.color}
          size={gridType.lockGlyph}
          testID="habit-lock-glyph"
        />
      </View>
      <Text style={{ ...LOCKED_NAME_STYLE, fontSize: gridType.lockedName }}>{habit.name}</Text>
    </View>
    <Text
      testID="unlock-label"
      style={{
        fontSize: gridType.lockedSubtitle,
        color: '#999',
        marginTop: spacing(0.5, scale),
        fontStyle: 'italic',
      }}
    >
      {getUnlockLabel(habit)}
    </Text>
  </TouchableOpacity>
);

const LockedTile = ({ onUnlockHabit, ...rest }: LockedTileProps) => {
  const [showUnlockConfirm, setShowUnlockConfirm] = useState(false);
  const handleUnlock = onUnlockHabit ? () => setShowUnlockConfirm(true) : undefined;
  return (
    <>
      <LockedTileButton {...rest} onUnlock={handleUnlock} />
      <ConfirmDialog
        visible={showUnlockConfirm}
        title={`Unlock "${rest.habit.name}"?`}
        message="This habit is yours to begin whenever you choose. Unlock it now, or leave it locked and come back to it later."
        testID="unlock-habit-confirm"
        cancelTestID="unlock-habit-cancel"
        confirmTestID="unlock-habit-confirm-button"
        confirmLabel="Unlock"
        onCancel={() => setShowUnlockConfirm(false)}
        onConfirm={() => {
          setShowUnlockConfirm(false);
          onUnlockHabit?.(rest.habit.id);
        }}
      />
    </>
  );
};

interface UnlockedTileProps {
  habit: Habit;
  stageColor: string;
  achievedTextColor: string;
  onOpenGoals?: () => void;
  onLongPress?: () => void;
  onIconPress?: () => void;
  onStoryPress?: () => void;
  onLogUnit?: HabitTileProps['onLogUnit'];
  tz: string;
}

const buildUnlockedTileStyle = (
  stageColor: string,
  scale: number,
  gridGutter: number,
  tileMinHeight: number,
) =>
  buildTileStyle(stageColor, scale, gridGutter, tileMinHeight, {
    backgroundColor: surface.canvas,
  });

interface TileProgressSectionProps {
  habit: Habit;
  tz: string;
  scale: number;
  tooltipFontSize: number;
  progressPercentage: number;
  progressBarColor: string;
  markers: TileMarkerSpec[];
  onLogUnit?: HabitTileProps['onLogUnit'];
  /** Told when a star hold begins and ends, so its release never presses the tile. */
  starHold: Pick<StarHoldPress, 'hold' | 'release'>;
}

/**
 * The tile's progress bar plus its own tooltip state and the shared star-fill
 * animation. The hook is always called (rules-of-hooks); a tile with no real
 * logger gets a no-op, and `hasLogUnit` gates whether the stars ever arm the
 * sweep. While a fill/revert runs the animated frame wins over the static
 * percent, mirroring the goal modal's bar.
 */
const TileProgressSection = ({
  habit,
  tz,
  scale,
  tooltipFontSize,
  progressPercentage,
  progressBarColor,
  markers,
  onLogUnit,
  starHold,
}: TileProgressSectionProps) => {
  const barHeight = Math.max(8, spacing(2, scale));
  const [tooltip, setTooltip] = useState<TierType | null>(null);
  const fill = useStarFill({
    habit,
    tz,
    progressPercent: progressPercentage,
    onLogUnit: onLogUnit ?? NOOP_LOG_UNIT,
    // A committed long-press fill dismisses its own tooltip, so the label never
    // lingers when the touch-end event fails to arrive (the reported symptom).
    onSettle: () => setTooltip(null),
  });
  const starFill: StarFillControls = {
    begin: (tier) => {
      starHold.hold();
      fill.begin(tier);
    },
    release: () => {
      fill.release();
      starHold.release();
    },
  };

  return (
    <ProgressBar
      habit={habit}
      barHeight={barHeight}
      progressPercentage={fill.displayPercent ?? progressPercentage}
      progressBarColor={progressBarColor}
      markers={markers}
      scale={scale}
      tooltipFontSize={tooltipFontSize}
      tooltip={tooltip}
      setTooltip={setTooltip}
      tz={tz}
      starFill={starFill}
      hasLogUnit={onLogUnit !== undefined}
    />
  );
};

/** The Glance chip (D04): the current run in the habit's cadence, never a "streak". */
export const formatStreakText = (
  habit: Habit,
  hasCompletedGoal: boolean,
  achievementPeriod: HabitPeriodKind,
): string =>
  `${formatStreakAdjective(habit.streak, streakPeriodKind(habit))} run${
    hasCompletedGoal ? ` · ${KEPT_COPY[achievementPeriod]}` : ''
  }`.toUpperCase();

const UnlockedTile = ({
  habit,
  stageColor,
  achievedTextColor,
  onOpenGoals,
  onLongPress,
  onIconPress,
  onStoryPress,
  onLogUnit,
  tz,
}: UnlockedTileProps) => {
  const { scale, gridGutter, tileMinHeight, iconInline, streakStacked, gridType } = useTileLayout();
  const { progressPercentage, progressBarColor, hasCompletedGoal, achievementPeriod, markers } =
    useHabitTileData(habit, tz, stageColor);

  const starHold = useStarHoldPress(onOpenGoals);

  return (
    <TouchableOpacity
      testID="habit-tile"
      style={buildUnlockedTileStyle(stageColor, scale, gridGutter, tileMinHeight)}
      onPressIn={starHold.forget}
      onPress={starHold.onPress}
      onLongPress={onLongPress}
    >
      <HabitHeader
        habit={habit}
        stageColor={stageColor}
        achievedTextColor={achievedTextColor}
        scale={scale}
        gridType={gridType}
        streakText={formatStreakText(habit, hasCompletedGoal, achievementPeriod)}
        hasCompletedGoal={hasCompletedGoal}
        iconInline={iconInline}
        streakStacked={streakStacked}
        onIconPress={onIconPress}
        onStoryPress={onStoryPress}
      />
      <TileProgressSection
        habit={habit}
        tz={tz}
        scale={scale}
        tooltipFontSize={gridType.tooltip}
        progressPercentage={progressPercentage}
        progressBarColor={progressBarColor}
        markers={markers}
        onLogUnit={onLogUnit}
        starHold={starHold}
      />
    </TouchableOpacity>
  );
};

/** A parent handler bound to this tile's own argument, or absent when the parent gave none. */
const bindTo = <T,>(handler: ((_arg: T) => void) | undefined, arg: T) =>
  handler ? () => handler(arg) : undefined;

const HabitTileComponent = ({
  habit,
  locked,
  onOpenGoals,
  onLongPress,
  onIconPress,
  onOpenStory,
  onUnlockHabit,
  onLogUnit,
  tz = DEFAULT_TIMEZONE,
  stageColor,
  achievedTextColor = '#fff',
  globalIndex = 0,
}: HabitTileProps) => {
  const { scale, gridGutter, tileMinHeight, gridType } = useTileLayout();
  const color = stageColor ?? STAGE_COLORS[habit.stage] ?? '#000';

  // Handlers are always provided (so they stay stable for React.memo), but
  // LockedTile deliberately does NOT expose onOpenGoals/onLongPress/onIconPress
  // in its UI — its only interaction is the unlock dialog. So those handlers
  // are never invoked for a locked row; the rendercount test pins this.
  if (locked) {
    return (
      <LockedTile
        habit={habit}
        stageColor={color}
        scale={scale}
        gridType={gridType}
        gridGutter={gridGutter}
        tileMinHeight={tileMinHeight}
        onUnlockHabit={onUnlockHabit}
      />
    );
  }

  // Bind the stable parent handlers to this tile's habit/index. These wrappers
  // are recreated only when the tile actually re-renders (below the memo
  // boundary), so they never defeat React.memo on unchanged rows.
  return (
    <UnlockedTile
      habit={habit}
      stageColor={color}
      achievedTextColor={achievedTextColor}
      onOpenGoals={bindTo(onOpenGoals, habit)}
      onLongPress={bindTo(onLongPress, habit)}
      onIconPress={bindTo(onIconPress, globalIndex)}
      onStoryPress={bindTo(onOpenStory, habit)}
      onLogUnit={onLogUnit}
      tz={tz}
    />
  );
};

// Memoized so a state change elsewhere (logging a unit, opening a modal) does
// not re-render every visible row — only rows whose props actually changed
// (issue #468). Relies on the parent passing stable handler references.
export const HabitTile = React.memo(HabitTileComponent);

export default HabitTile;
