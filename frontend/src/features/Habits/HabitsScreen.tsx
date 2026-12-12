// HabitsScreen.tsx

import type { BottomTabScreenProps } from '@react-navigation/bottom-tabs';
import React, { useCallback, useMemo } from 'react';
import {
  ActivityIndicator,
  FlatList,
  ScrollView,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { useAuth } from '../../context/AuthContext';
import { useTheme } from '../../design/ThemeContext';
import { spacing } from '../../design/tokens';
import useResponsive from '../../design/useResponsive';
import { detectDeviceTimezone } from '../../utils/dateUtils';
import { PassBeginsNotice } from '../Program/PassBeginsNotice';

import AddHabitModal from './components/AddHabitModal';
import DroppedCheckInNotice from './components/DroppedCheckInNotice';
import EnergyHandoffNotice from './components/EnergyHandoffNotice';
import GoalModal from './components/GoalModal';
import HabitEmojiPicker from './components/HabitEmojiPicker';
import { HabitGoblinAuthoritativePanel } from './components/HabitGoblinAuthoritativePanel';
import { HabitGoblinSyncNotice } from './components/HabitGoblinSyncNotice';
import HabitsDrawer from './components/HabitsDrawer';
import { HabitsEmptyState } from './components/HabitsEmptyState';
import HabitSettingsModal from './components/HabitSettingsModal';
import OnboardingModal from './components/OnboardingModal';
import ReorderHabitsModal from './components/ReorderHabitsModal';
import { MAX_HABITS } from './constants';
import { habitGridType } from './habitGridType';
import styles from './Habits.styles';
import type { AddHabitInput, Habit } from './Habits.types';
import HabitTile, { useTileLayout } from './HabitTile';
import {
  buildPagedHabits,
  countCarryover,
  formatStageRange,
  habitColorAtSlot,
  isHabitUnlocked,
  stageRangeForPage,
} from './HabitUtils';
import { useEnergyOnboardingIntent } from './hooks/useEnergyOnboardingIntent';
import { useHabits } from './hooks/useHabits';
import { useModalCoordinator } from './hooks/useModalCoordinator';
import { usePagination } from './hooks/usePagination';
import { usePaginationBarVisibility } from './hooks/usePaginationBarVisibility';
import { HabitStorySheet } from './story/HabitStorySheet';

import { DrawerNavSection, ScreenDrawer, useScreenDrawer } from '@/components/drawer';
import { ContentContainer } from '@/components/layout/ContentContainer';
import ReturnHabitsMoments from '@/features/Return/ReturnHabitsMoments';
import type { RootTabParamList } from '@/navigation/BottomTabs';

/** Habits per page — the ceiling that fills the screen 1-up on mobile and 2x5 on landscape/desktop. */
const HABITS_PER_PAGE = MAX_HABITS;

const MODE_LABELS: Record<string, string> = {
  edit: 'Edit Mode',
  quickLog: 'Quick Log Mode',
};

export const ModeBar = ({ mode, onExit }: { mode: string; onExit: () => void }) => (
  <View style={styles.energyScaffoldingContainer}>
    <View style={styles.energyScaffoldingButton}>
      <Text style={styles.energyScaffoldingButtonText}>{MODE_LABELS[mode] ?? mode}</Text>
    </View>
    <TouchableOpacity
      testID="exit-mode"
      onPress={onExit}
      accessibilityRole="button"
      accessibilityLabel={`Exit ${MODE_LABELS[mode] ?? mode}`}
      style={styles.archiveEnergyButton}
    >
      <Text>Exit</Text>
    </TouchableOpacity>
  </View>
);

const openModalForMode = (
  mode: string,
  open: ReturnType<typeof useModalCoordinator>['open'],
  logUnit: ReturnType<typeof useHabits>['actions']['logUnit'],
  itemId: number,
) => {
  if (mode === 'edit') open('settings');
  else if (mode === 'quickLog') logUnit(itemId, 1);
  else open('goal');
};

interface HabitModalsProps {
  modals: ReturnType<typeof useModalCoordinator>;
  selectedHabit: Habit | null;
  habits: Habit[];
  actions: ReturnType<typeof useHabits>['actions'];
  onAddHabit: (_input: AddHabitInput) => Promise<void>;
  userTimezone: string;
}

const HabitDataModals = ({
  modals,
  selectedHabit,
  actions,
}: Omit<HabitModalsProps, 'habits' | 'onAddHabit' | 'userTimezone'>) => (
  <>
    <GoalModal
      visible={modals.goal}
      habit={selectedHabit}
      onClose={() => modals.close('goal')}
      onUpdateGoal={actions.updateGoal}
      onUpdateGoalUnits={actions.updateGoalUnits}
      onLogUnit={actions.logUnit}
      onUpdateHabit={actions.updateHabit}
    />
    <HabitStorySheet
      visible={modals.story}
      habit={selectedHabit}
      onClose={() => modals.close('story')}
    />
  </>
);

const HabitWriteModals = ({
  modals,
  selectedHabit,
  habits,
  actions,
  onAddHabit,
  userTimezone,
}: HabitModalsProps) => (
  <>
    <HabitSettingsModal
      visible={modals.settings}
      habit={selectedHabit}
      onClose={() => modals.close('settings')}
      onUpdate={actions.updateHabit}
      onDelete={actions.deleteHabit}
      onOpenReorderModal={() => {
        modals.close('settings');
        modals.open('reorder');
      }}
      allHabits={habits}
    />
    <ReorderHabitsModal
      visible={modals.reorder}
      habits={habits}
      userTimezone={userTimezone}
      onClose={() => modals.close('reorder')}
      onSaveOrder={actions.saveHabitOrder}
    />
    <OnboardingModal
      visible={modals.onboarding}
      onClose={() => modals.close('onboarding')}
      onSaveHabits={actions.onboardingSave}
      existingHabits={habits}
      userTimezone={userTimezone}
    />
    <AddHabitModal
      visible={modals.addHabit}
      onClose={() => modals.close('addHabit')}
      onAdd={onAddHabit}
    />
    <HabitEmojiPicker
      visible={modals.emojiPicker}
      onSelect={(emoji) => {
        actions.emojiSelect(emoji);
        modals.close('emojiPicker');
      }}
      onClose={() => modals.close('emojiPicker')}
    />
  </>
);

const HabitModals = (props: HabitModalsProps) => (
  <>
    <HabitDataModals
      modals={props.modals}
      selectedHabit={props.selectedHabit}
      actions={props.actions}
    />
    <HabitWriteModals
      modals={props.modals}
      selectedHabit={props.selectedHabit}
      habits={props.habits}
      actions={props.actions}
      onAddHabit={props.onAddHabit}
      userTimezone={props.userTimezone}
    />
  </>
);

export const ErrorBanner = ({ error, onRetry }: { error: string; onRetry: () => void }) => (
  <View style={styles.errorBanner} testID="habits-error-banner">
    <Text style={styles.errorBannerText} accessibilityRole="alert">
      {error}
    </Text>
    <TouchableOpacity testID="retry-button" onPress={onRetry} style={styles.errorBannerButton}>
      <Text style={styles.energyScaffoldingButtonText}>Retry</Text>
    </TouchableOpacity>
  </View>
);

const LoadingSpinner = () => (
  <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
    <ActivityIndicator testID="loading-spinner" size="large" />
  </View>
);

export const EnergyCTA = ({ onOpen, onArchive }: { onOpen: () => void; onArchive: () => void }) => (
  <View style={styles.energyScaffoldingContainer}>
    <TouchableOpacity
      style={styles.energyScaffoldingButton}
      onPress={onOpen}
      accessibilityRole="button"
      accessibilityLabel="Start Energy Scaffolding"
    >
      <Text style={styles.energyScaffoldingButtonText}>Start Energy Scaffolding</Text>
    </TouchableOpacity>
    <TouchableOpacity
      testID="archive-energy-cta"
      onPress={onArchive}
      accessibilityRole="button"
      accessibilityLabel="Archive This energy scaffolding prompt"
      style={styles.archiveEnergyButton}
    >
      <Text>Archive This</Text>
    </TouchableOpacity>
  </View>
);

interface HabitListProps {
  habits: Habit[];
  columns: number;
  gridGutter: number;
  renderItem: (_info: { item: Habit; index: number }) => React.ReactElement;
}

export const HabitList = ({ habits, columns, gridGutter, renderItem }: HabitListProps) => {
  // Fixed row pitch = tile min-height + its top/bottom margins (gridGutter/2
  // each). Supplying getItemLayout lets the list skip async measurement and
  // restore scroll synchronously. Derived from the same useTileLayout the tiles
  // size themselves with, so there are no magic numbers and the two can't drift.
  const { tileMinHeight } = useTileLayout();
  const rowHeight = tileMinHeight + gridGutter;
  const getItemLayout = useCallback(
    (_data: ArrayLike<Habit> | null | undefined, index: number) => ({
      length: rowHeight,
      offset: rowHeight * Math.floor(index / columns),
      index,
    }),
    [rowHeight, columns],
  );
  return (
    <FlatList
      // ``key`` on numColumns is required, not incidental: RN's FlatList throws
      // an invariant ("Changing numColumns on the fly is not supported") when
      // numColumns changes on a live instance (FlatList.js), so a column flip
      // (portrait↔landscape) must remount. It only changes on that flip — not
      // on every render.
      //
      // The remount does discard scroll position, and a full page has some to
      // discard: `e2e/habits-viewport.browser.e2e.test.ts` measures 147px of
      // scroll at 1280x720 and 129px at 390x844. Carrying the pixel offset
      // across the flip would not help — the same offset addresses a different
      // row once the column count changes — so it is dropped deliberately
      // rather than because there is nothing there.
      key={`cols-${columns}`}
      testID="habits-list"
      data={habits}
      keyExtractor={(item) => item.id?.toString() ?? item.name}
      renderItem={renderItem}
      numColumns={columns}
      getItemLayout={getItemLayout}
      columnWrapperStyle={columns > 1 ? { gap: gridGutter } : undefined}
      contentContainerStyle={[
        styles.habitsGrid,
        { padding: gridGutter / 2, paddingBottom: gridGutter / 2 },
      ]}
    />
  );
};

interface PaginationBarProps {
  page: number;
  pageCount: number;
  onPrev: () => void;
  onNext: () => void;
  /** Viewport width; the bar's text follows the type ramp for it. */
  width: number;
  stageStart?: number;
  stageEnd?: number;
  /** Signed-page bounds flags; legacy callers omit them and fall back to 0-based math. */
  canPrev?: boolean;
  canNext?: boolean;
  /** 1-based position within the signed page span (page - minPage + 1). */
  pagePosition?: number;
}

export const PaginationBar = ({
  page,
  pageCount,
  onPrev,
  onNext,
  width,
  stageStart,
  stageEnd,
  canPrev = page > 0,
  canNext = page < pageCount - 1,
  pagePosition = page + 1,
}: PaginationBarProps) => {
  const { paginationControl, paginationLabel } = habitGridType(width);
  // The visible label names the stage range this page covers; the page position
  // (redundant for sighted users who read the range) is folded into this same
  // Text's accessibility label so screen readers announce where they are. The
  // label lives on the Text — an accessibility element — rather than the
  // container, whose own accessibleLabel would be swallowed by its focusable
  // children.
  const rangeText = formatStageRange(stageStart!, stageEnd!);
  const positionLabel = `Stages ${rangeText}, page ${pagePosition} of ${pageCount}`;
  return (
    <View style={styles.paginationBar} testID="habits-pagination">
      <TouchableOpacity
        testID="pagination-prev"
        onPress={onPrev}
        disabled={!canPrev}
        accessibilityRole="button"
        accessibilityLabel="Previous page"
        accessibilityState={{ disabled: !canPrev }}
        style={[styles.paginationButton, !canPrev && styles.disabledButton]}
      >
        <Text style={[styles.paginationButtonText, { fontSize: paginationControl }]}>Prev</Text>
      </TouchableOpacity>
      <Text
        style={[styles.paginationLabel, { fontSize: paginationLabel }]}
        testID="pagination-label"
        accessibilityLabel={positionLabel}
      >
        Stages {rangeText}
      </Text>
      <TouchableOpacity
        testID="pagination-next"
        onPress={onNext}
        disabled={!canNext}
        accessibilityRole="button"
        accessibilityLabel="Next page"
        accessibilityState={{ disabled: !canNext }}
        style={[styles.paginationButton, !canNext && styles.disabledButton]}
      >
        <Text style={[styles.paginationButtonText, { fontSize: paginationControl }]}>Next</Text>
      </TouchableOpacity>
    </View>
  );
};

interface EnergyFooterProps {
  showCTA: boolean;
  showArchive: boolean;
  mode: string;
  onOpen: () => void;
  onArchive: () => void;
  onExitMode: () => void;
}

const EnergyFooter = ({
  showCTA,
  showArchive,
  mode,
  onOpen,
  onArchive,
  onExitMode,
}: EnergyFooterProps) => (
  <>
    {showCTA && mode === 'normal' && <EnergyCTA onOpen={onOpen} onArchive={onArchive} />}
    {!showCTA && showArchive && (
      <Text style={styles.archivedMessage}>Energy Scaffolding button moved to menu.</Text>
    )}
    {mode !== 'normal' && <ModeBar mode={mode} onExit={onExitMode} />}
  </>
);

interface TileHandlers {
  handleOpenGoals: (_item: Habit) => void;
  handleOpenStory: (_item: Habit) => void;
  handleLongPress: (_item: Habit) => void;
  handleIconPress: (_index: number) => void;
}

// Stable per-tile handlers: the tile binds these to its own habit/index, so
// unchanged rows keep identical prop references and React.memo skips them.
const useTileHandlers = (
  mode: string,
  open: ReturnType<typeof useModalCoordinator>['open'],
  actions: ReturnType<typeof useHabits>['actions'],
  setSelectedHabit: (_h: Habit) => void,
): TileHandlers => {
  // Depend on the specific stable function refs, not the whole ``actions``
  // object, so the memo optimization holds even if ``actions`` were ever
  // rebuilt per render (issue #468 review).
  const { iconPress, logUnit } = actions;
  const handleOpenGoals = useCallback(
    (item: Habit) => {
      setSelectedHabit(item);
      openModalForMode(mode, open, logUnit, item.id!);
    },
    [mode, open, logUnit, setSelectedHabit],
  );
  const handleLongPress = useCallback(
    (item: Habit) => {
      setSelectedHabit(item);
      open('settings');
    },
    [open, setSelectedHabit],
  );
  const handleIconPress = useCallback(
    (globalIndex: number) => {
      iconPress(globalIndex);
      open('emojiPicker');
    },
    [iconPress, open],
  );
  const handleOpenStory = useCallback(
    (item: Habit) => {
      setSelectedHabit(item);
      open('story');
    },
    [open, setSelectedHabit],
  );
  return { handleOpenGoals, handleOpenStory, handleLongPress, handleIconPress };
};

const useHabitTileRenderer = (
  mode: string,
  modals: ReturnType<typeof useModalCoordinator>,
  actions: ReturnType<typeof useHabits>['actions'],
  setSelectedHabit: (_h: Habit) => void,
  tz: string,
  flatIndices: number[],
  colorIndices: number[],
) => {
  const { accent: activeAccent } = useTheme();
  const handlers = useTileHandlers(mode, modals.open, actions, setSelectedHabit);
  const { handleOpenGoals, handleOpenStory, handleLongPress, handleIconPress } = handlers;
  const { unlockHabit, logUnit } = actions;
  return useCallback(
    ({ item, index }: { item: Habit; index: number }) => {
      const isLocked = !isHabitUnlocked(item);
      // globalIndex is the habit's true flat-list position — it drives icon
      // editing into that array. colorIndex is the signed display slot
      // Program slots follow the stage gradient; carryover uses one unranked theme accent.
      const slot = colorIndices[index] ?? index;
      return (
        <HabitTile
          habit={item}
          locked={isLocked}
          stageColor={habitColorAtSlot(slot, activeAccent.primary)}
          achievedTextColor={slot < 0 ? activeAccent.onPrimary : undefined}
          globalIndex={flatIndices[index] ?? index}
          onOpenGoals={handleOpenGoals}
          onOpenStory={handleOpenStory}
          onLongPress={handleLongPress}
          onIconPress={handleIconPress}
          onUnlockHabit={unlockHabit}
          onLogUnit={logUnit}
          tz={tz}
        />
      );
    },
    [
      flatIndices,
      colorIndices,
      activeAccent,
      tz,
      handleOpenGoals,
      handleOpenStory,
      handleLongPress,
      handleIconPress,
      unlockHabit,
      logUnit,
    ],
  );
};

const useSelectMode = (setMode: (_m: 'quickLog' | 'edit') => void, closeAll: () => void) =>
  useCallback(
    (m: 'quickLog' | 'edit') => {
      setMode(m);
      closeAll();
    },
    [setMode, closeAll],
  );

const useToggleReveal = (
  habits: ReturnType<typeof useHabits>['habits'],
  actions: ReturnType<typeof useHabits>['actions'],
  closeAll: () => void,
) => {
  const allRevealed = habits.every(isHabitUnlocked);
  const handleToggleReveal = useCallback(() => {
    if (allRevealed) {
      actions.lockUntouchedHabits();
    } else {
      actions.revealAllHabits();
    }
    closeAll();
  }, [allRevealed, actions, closeAll]);
  return { allRevealed, handleToggleReveal };
};

interface HabitsContentProps {
  habits: Habit[];
  loading: boolean;
  error: string | null;
  columns: number;
  gridGutter: number;
  renderItem: (_info: { item: Habit; index: number }) => React.ReactElement;
  onRetry: () => void;
  onAddHabit: () => void;
  pagination: PaginationBarProps | null;
  /** Stage bounds for the current lap's empty state; omitted on the first-run page. */
  emptyStageStart?: number;
  emptyStageEnd?: number;
  /** The account zone the next-pass notice counts days in (#3728); device zone when absent. */
  userTimezone?: string;
}

interface HabitsBodyProps {
  showEmpty: boolean;
  habits: Habit[];
  columns: number;
  gridGutter: number;
  renderItem: (_info: { item: Habit; index: number }) => React.ReactElement;
  onAddHabit: () => void;
  pagination: PaginationBarProps | null;
  emptyStageStart?: number;
  emptyStageEnd?: number;
}

// Empty state and list swap on showEmpty, but the pagination bar renders
// alongside either so a full lap's trailing invite page is never stranded
// without a way back to the populated laps.
const HabitsBody = ({
  showEmpty,
  habits,
  columns,
  gridGutter,
  renderItem,
  onAddHabit,
  pagination,
  emptyStageStart,
  emptyStageEnd,
}: HabitsBodyProps) => (
  <>
    {showEmpty && (
      <HabitsEmptyState onAdd={onAddHabit} stageStart={emptyStageStart} stageEnd={emptyStageEnd} />
    )}
    {!showEmpty && habits.length > 0 && (
      <HabitList
        habits={habits}
        columns={columns}
        gridGutter={gridGutter}
        renderItem={renderItem}
      />
    )}
    {pagination && (
      <PaginationBar
        page={pagination.page}
        pageCount={pagination.pageCount}
        onPrev={pagination.onPrev}
        onNext={pagination.onNext}
        width={pagination.width}
        stageStart={pagination.stageStart}
        stageEnd={pagination.stageEnd}
        canPrev={pagination.canPrev}
        canNext={pagination.canNext}
        pagePosition={pagination.pagePosition}
      />
    )}
  </>
);

const ZeroHabitScroller = ({ children }: { children: React.ReactNode }) => (
  <ScrollView
    style={styles.zeroHabitScroll}
    contentContainerStyle={styles.zeroHabitScrollContent}
    testID="habits-zero-state-scroll"
  >
    {children}
  </ScrollView>
);

export const HabitsContent = ({
  habits,
  loading,
  error,
  columns,
  gridGutter,
  renderItem,
  onRetry,
  onAddHabit,
  pagination,
  emptyStageStart,
  emptyStageEnd,
  userTimezone = detectDeviceTimezone(),
}: HabitsContentProps) => {
  // First-run guidance; suppressed during loading/error (audit-ux-07).
  const showEmpty = !loading && !error && habits.length === 0;
  const content = (
    <>
      {error && <ErrorBanner error={error} onRetry={onRetry} />}
      {/* Self-suppressing: renders nothing unless a queued check-in was lost. */}
      <DroppedCheckInNotice />
      {/* Self-suppressing: replays and surfaces authoritative-service writes. */}
      <HabitGoblinSyncNotice />
      <HabitGoblinAuthoritativePanel />
      {/* Self-suppressing: renders nothing unless a pass waits to begin (#3728). */}
      {/* Inset by the list's padding plus a tile's own margin (half a gutter
          each), so it hangs from the tiles' edge. */}
      <PassBeginsNotice tz={userTimezone} inset={gridGutter} />
      {loading && <LoadingSpinner />}
      {!loading && (
        <HabitsBody
          showEmpty={showEmpty}
          habits={habits}
          columns={columns}
          gridGutter={gridGutter}
          renderItem={renderItem}
          onAddHabit={onAddHabit}
          pagination={pagination}
          emptyStageStart={emptyStageStart}
          emptyStageEnd={emptyStageEnd}
        />
      )}
    </>
  );
  // The authoritative panel and first-run guidance can exceed the bounded
  // screen at 200% zoom. Keep that zero-habit composition in one real scroller
  // so its CTA remains above (and reachable past) the in-flow Energy footer.
  // Populated pages retain their FlatList as the sole scroll owner.
  if (!loading && habits.length === 0) {
    return <ZeroHabitScroller>{content}</ZeroHabitScroller>;
  }
  return content;
};

/**
 * Range-aware empty-state bounds for the current page. Page 0 keeps the plain
 * first-run guidance (undefined bounds); trailing (positive) and leading
 * (negative) invite pages name the stage span they cover.
 */
const lapInviteRange = (page: number): { start?: number; end?: number } => {
  if (page === 0) return { start: undefined, end: undefined };
  return stageRangeForPage(page, HABITS_PER_PAGE);
};

const useHabitsScreenState = () => {
  const habitsReturn = useHabits();
  const modals = useModalCoordinator();
  const responsive = useResponsive();
  const { userTimezone } = useAuth();
  const carryoverCount = countCarryover(habitsReturn.habits);
  const programCount = habitsReturn.habits.length - carryoverCount;
  const pagination = usePagination(programCount, HABITS_PER_PAGE, carryoverCount);
  const { start: emptyStageStart, end: emptyStageEnd } = lapInviteRange(pagination.page);
  const paged = useMemo(
    () => buildPagedHabits(habitsReturn.habits, pagination.page, HABITS_PER_PAGE),
    [habitsReturn.habits, pagination.page],
  );
  const handleSelectMode = useSelectMode(habitsReturn.setMode, modals.closeAll);
  const renderHabitTile = useHabitTileRenderer(
    habitsReturn.mode,
    modals,
    habitsReturn.actions,
    habitsReturn.setSelectedHabit,
    userTimezone,
    paged.flatIndices,
    paged.colorIndices,
  );
  const reveal = useToggleReveal(habitsReturn.habits, habitsReturn.actions, modals.closeAll);
  /**
   * Wrap addHabit so the modal can await it, the screen jumps to the page
   * containing the new row, and failures surface before close. Adding from a
   * negative lap creates a carryover habit and stays on the carryover side.
   */
  const handleAddHabit = useCallback(
    async (input: AddHabitInput) => {
      const isCarryover = pagination.page < 0;
      await habitsReturn.actions.addHabit(input, isCarryover);
      if (isCarryover) pagination.goFirstCarryover();
      else pagination.goLast();
    },
    [habitsReturn.actions, pagination],
  );
  return {
    ...habitsReturn,
    modals,
    responsive,
    pagination,
    pagedHabits: paged.habits,
    emptyStageStart,
    emptyStageEnd,
    handleSelectMode,
    renderHabitTile,
    handleAddHabit,
    userTimezone,
    ...reveal,
  };
};

/** 1-based position of the current page within the signed span, for screen readers. */
const pagePositionOf = (pagination: ReturnType<typeof usePagination>): number =>
  pagination.page - pagination.minPage + 1;

const buildPaginationProps = (
  pagination: ReturnType<typeof usePagination>,
  width: number,
): PaginationBarProps | null => {
  if (pagination.pageCount <= 1) return null;
  const { start, end } = stageRangeForPage(pagination.page, HABITS_PER_PAGE);
  return {
    page: pagination.page,
    pageCount: pagination.pageCount,
    onPrev: pagination.goPrev,
    onNext: pagination.goNext,
    width,
    stageStart: start,
    stageEnd: end,
    canPrev: pagination.canPrev,
    canNext: pagination.canNext,
    pagePosition: pagePositionOf(pagination),
  };
};

interface HabitsContentSectionProps {
  state: ReturnType<typeof useHabitsScreenState>;
  columns: number;
  gridGutter: number;
  paginationProps: PaginationBarProps | null;
}

const HabitsContentSection = ({
  state,
  columns,
  gridGutter,
  paginationProps,
}: HabitsContentSectionProps) => (
  <HabitsContent
    habits={state.pagedHabits}
    loading={state.loading}
    error={state.error}
    columns={columns}
    gridGutter={gridGutter}
    renderItem={state.renderHabitTile}
    onRetry={() => void state.actions.loadHabits()}
    onAddHabit={() => state.modals.open('addHabit')}
    pagination={paginationProps}
    emptyStageStart={state.emptyStageStart}
    emptyStageEnd={state.emptyStageEnd}
    userTimezone={state.userTimezone}
  />
);

interface HabitsScreenDrawerProps {
  state: ReturnType<typeof useHabitsScreenState>;
  drawer: ReturnType<typeof useScreenDrawer>;
  barVisible: boolean;
  toggleBarVisible: () => void;
}

// The header drawer: every moved overflow-menu action plus the stage pager and
// the in-body-bar show/hide toggle. Kept as its own component so the screen's
// render stays small and the drawer wiring lives in one place.
const HabitsScreenDrawer = ({
  state,
  drawer,
  barVisible,
  toggleBarVisible,
}: HabitsScreenDrawerProps) => {
  const { modals, pagination } = state;
  const drawerRange = stageRangeForPage(pagination.page, HABITS_PER_PAGE);
  return (
    <ScreenDrawer visible={drawer.isOpen} onClose={drawer.close} screenName="Habits" title="Habits">
      <DrawerNavSection currentScreen="Habits" onNavigate={drawer.close} />
      <HabitsDrawer
        onSelectMode={state.handleSelectMode}
        onOpenOnboarding={() => modals.open('onboarding')}
        onOpenAddHabit={() => modals.open('addHabit')}
        allRevealed={state.allRevealed}
        onToggleReveal={state.handleToggleReveal}
        page={pagination.page}
        pageCount={pagination.pageCount}
        onPrev={pagination.goPrev}
        onNext={pagination.goNext}
        canPrev={pagination.canPrev}
        canNext={pagination.canNext}
        pagePosition={pagePositionOf(pagination)}
        stageStart={drawerRange.start}
        stageEnd={drawerRange.end}
        barVisible={barVisible}
        onToggleBarVisible={toggleBarVisible}
        onClose={drawer.close}
      />
    </ScreenDrawer>
  );
};

function useCourseEnergyIntent(
  { route, navigation }: Partial<BottomTabScreenProps<RootTabParamList, 'Habits'>>,
  modals: ReturnType<typeof useHabitsScreenState>['modals'],
) {
  const clearIntent = useCallback(
    () =>
      navigation?.setParams({
        onboardingIntent: undefined,
        onboardingOwner: undefined,
        onboardingGeneration: undefined,
        onboardingSession: undefined,
      }),
    [navigation],
  );
  const openEnergy = useCallback(() => modals.open('onboarding'), [modals]);
  return useEnergyOnboardingIntent(route?.params, navigation ? clearIntent : undefined, openEnergy);
}

/** The held Course handoff's wait, beside the error banner that may already offer its retry. */
const CourseEnergyHandoffNotice = ({
  handoff,
  state,
}: {
  handoff: ReturnType<typeof useCourseEnergyIntent>;
  state: ReturnType<typeof useHabitsScreenState>;
}) => (
  <EnergyHandoffNotice
    status={handoff.status}
    showRetry={state.error === null}
    onRetry={() => void state.actions.loadHabits()}
    onCancel={handoff.cancel}
  />
);

/** The Return's habit triage and re-weigh (#3953), re-read whenever this tab regains focus. */
const HabitsReturnMoments = ({
  state,
  navigation,
}: {
  state: ReturnType<typeof useHabitsScreenState>;
  navigation: BottomTabScreenProps<RootTabParamList, 'Habits'>['navigation'] | undefined;
}) => {
  const addFocusListener = useCallback(
    (listener: () => void) => navigation?.addListener('focus', listener) ?? (() => undefined),
    [navigation],
  );
  const { actions, modals } = state;
  return (
    <ReturnHabitsMoments
      habits={state.habits}
      onUpdateHabit={actions.updateHabit}
      onOpenReorder={() => modals.open('reorder')}
      onHabitsChanged={() => void actions.loadHabits()}
      addFocusListener={addFocusListener}
    />
  );
};

const HabitsScreen = ({
  route,
  navigation,
}: Partial<BottomTabScreenProps<RootTabParamList, 'Habits'>> = {}) => {
  const state = useHabitsScreenState();
  const { habits, modals, actions, ui, responsive, pagination } = state;
  const energyHandoff = useCourseEnergyIntent({ route, navigation }, modals);
  const { columns, gridGutter, scale, width, isLG, isXL } = responsive;
  const drawer = useScreenDrawer('Habits');
  const { barVisible, toggleBarVisible } = usePaginationBarVisibility();
  // The in-body bar is suppressed while hidden; the drawer's pager stays wired
  // regardless so the user can always page or re-show the bar.
  const paginationProps = barVisible ? buildPaginationProps(pagination, width) : null;
  return (
    <SafeAreaView style={[styles.container, { padding: spacing(isLG || isXL ? 2 : 1, scale) }]}>
      <ContentContainer fill>
        <CourseEnergyHandoffNotice handoff={energyHandoff} state={state} />
        <HabitsReturnMoments state={state} navigation={navigation} />
        <HabitsContentSection
          state={state}
          columns={columns}
          gridGutter={gridGutter}
          paginationProps={paginationProps}
        />
        <EnergyFooter
          showCTA={ui.showEnergyCTA}
          showArchive={ui.showArchiveMessage}
          mode={state.mode}
          onOpen={() => modals.open('onboarding')}
          onArchive={ui.archiveEnergyCTA}
          onExitMode={() => state.setMode('normal')}
        />
        <HabitModals
          modals={modals}
          selectedHabit={state.selectedHabit}
          habits={habits}
          actions={actions}
          onAddHabit={state.handleAddHabit}
          userTimezone={state.userTimezone}
        />
      </ContentContainer>
      <HabitsScreenDrawer
        state={state}
        drawer={drawer}
        barVisible={barVisible}
        toggleBarVisible={toggleBarVisible}
      />
    </SafeAreaView>
  );
};

export default HabitsScreen;
