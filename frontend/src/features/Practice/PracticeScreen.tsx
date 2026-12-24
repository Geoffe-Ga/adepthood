/**
 * `PracticeScreen` — the full-bleed dark "player".
 *
 * The whole screen is a single deep-umber card (`showcase.canvas`): a centered
 * `Practice | Catalog` tab switcher at the top, the session centered in the
 * middle, and the weekly-progress footer at the foot. The player body sits in
 * a scroller whose content container owns a single grow, so a tall viewport
 * renders exactly as a fixed layout would while a short one (laptop web) can
 * reach the controls below the fold. The Catalog tab embeds the shared catalog
 * list in place on its light paper ground — choosing a practice there flips
 * straight back to the player with the new practice live, no push navigation.
 * The flip cross-fades both ways (`useTabCrossFade`): the outgoing surface stays
 * mounted, out of reach of touch and assistive tech, for one `motion.threshold`
 * while the incoming one fades in over it, and swaps at once under reduced
 * motion.
 * The switcher hides while a session is running or paused so nothing competes
 * with the ritual.
 *
 * Composition stays layered:
 *   - `useActivePractice` resolves the user's active practice + effective
 *     config from the stage catalogue and any per-user overrides.
 *   - `useWeeklyProgress` reads the ritual-04 insights endpoint (with a
 *     fallback to the legacy `week-count` route) for the footer.
 *   - `ActiveRitualSession` owns the engine, mode dispatch, configurator
 *     sheet, and the ritual-12 insight capture modal when a practice is
 *     active; its status is mirrored up here to gate the switcher.
 *   - `PracticeIdentityHeader` pins the player identity (tappable stage chip
 *     over the effective ritual name as the display title, with the customize
 *     pencil on that same row) to the top region, and collapses to the title
 *     alone while a session runs.
 *   - `QuickLaunchWriting` sits under the identity header when — and only
 *     when — the active practice is `Journaling`, and takes the writer straight
 *     to a journal page with the practice's own length already running. It is
 *     an affordance, not a prompt: absent for everyone else, and silent about
 *     how often it is used. It stays tappable while the player's own session is
 *     running, which is deliberate rather than an oversight: nothing in this
 *     screen or in `useRitualEngine` persists a running ritual -- no storage, no
 *     `beforeRemove` guard, no resume path -- so an in-player session is already
 *     lost to a tab switch or a back gesture. Hiding the button here would
 *     single out one exit from a screen every other exit abandons, and imply a
 *     durability the engine does not have.
 *   - `LogPracticeSessionSheet`, opened from the drawer, records a sitting done
 *     away from the app. It is hosted here rather than inside the session
 *     because it needs the `user_practice_id` only `useActivePractice`
 *     resolves, and it drives the same optimistic weekly trio the timer does.
 *
 * When no practice is set for the stage the screen shows a minimal dark
 * empty state whose only action flips to the embedded Catalog tab.
 *
 * One automatic stage load is taken per session and no more. When it comes
 * back with nothing the screen used to fall through to the store's default
 * stage of 1 and present it as the user's own; it now says so instead, in a
 * strip above the player that carries the deliberate retry --
 * `UnconfirmedStageNotice`, and the reasoning for its shape, are below.
 */
import { useFocusEffect, useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import { Flower2 } from 'lucide-react-native';
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Animated,
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import WeeklyProgress from './WeeklyProgress';

import type { PracticeSessionResponse } from '@/api';
import { decorativeHidden } from '@/components/a11yHidden';
import {
  DrawerNavSection,
  ScreenDrawer,
  useScreenDrawer,
  type ScreenDrawerState,
} from '@/components/drawer';
import { Glyph } from '@/components/Glyph';
import { ContentContainer } from '@/components/layout/ContentContainer';
import { useAuth } from '@/context/AuthContext';
import {
  BORDER_RADIUS,
  SPACING,
  accent,
  accentDark,
  editorialType,
  onShowcase,
  showcase,
  surface,
  touchTarget,
} from '@/design/tokens';
import { morningPageTitle } from '@/features/Journal/morningPagesCopy';
import { planQuickLaunch } from '@/features/Journal/quickLaunchWriting';
import type { WritingQuickLaunch } from '@/features/Journal/quickLaunchWriting';
import { stageService } from '@/features/Map/services/stageService';
import ActiveRitualSession, {
  type ActiveRitualSessionHandle,
} from '@/features/Practice/components/ActiveRitualSession';
import LogPracticeSessionSheet from '@/features/Practice/components/LogPracticeSessionSheet';
import PracticeCatalogSwitcher, {
  type PracticeTab,
} from '@/features/Practice/components/PracticeCatalogSwitcher';
import PracticeDetailSheet from '@/features/Practice/components/PracticeDetailSheet';
import PracticeDrawer, {
  ReturnPracticeDrawer,
} from '@/features/Practice/components/PracticeDrawer';
import PracticeHabitConnection from '@/features/Practice/components/PracticeHabitConnection';
import {
  PracticeHabitSessionControls,
  usePracticeHabitSession,
  type PracticeHabitBindings,
} from '@/features/Practice/components/PracticeHabitSessionProvider';
import PracticeIdentityHeader from '@/features/Practice/components/PracticeIdentityHeader';
import QuickLaunchWriting from '@/features/Practice/components/QuickLaunchWriting';
import ReturnPracticeRecord, {
  useNotedSit,
} from '@/features/Practice/components/ReturnPracticeRecord';
import type { RitualState } from '@/features/Practice/engine/types';
import { useActivePractice } from '@/features/Practice/hooks/useActivePractice';
import {
  useDetailOverlay,
  type DetailOverlayState,
} from '@/features/Practice/hooks/useDetailOverlay';
import { useWeeklyProgress } from '@/features/Practice/hooks/useWeeklyProgress';
import PracticeCatalogList from '@/features/Practice/screens/PracticeCatalogList';
import ReturnPracticePlayer, {
  type ReturnPracticePlayerProps,
} from '@/features/Return/ReturnPracticePlayer';
import { useReturnPractice } from '@/features/Return/useReturnPractice';
import { useTabCrossFade } from '@/hooks/useTabCrossFade';
import { useThresholdFade } from '@/hooks/useThresholdFade';
import { useAppRoute } from '@/navigation/hooks';
import type { RootStackParamList } from '@/navigation/RootStack';
import { getActiveUser, getActiveUserGeneration } from '@/storage/userScope';
import { useDerivedCurrentStage } from '@/store/useProgramProgression';
import { selectProgramStartDate, useProgramStore } from '@/store/useProgramStore';
import {
  selectCurrentStage,
  selectStages,
  selectStagesAttempted,
  selectStagesError,
  selectStagesLoading,
  useStageStore,
} from '@/store/useStageStore';
import { todayInUserTZ } from '@/utils/dateUtils';

type ActivePracticeHook = ReturnType<typeof useActivePractice>;
type WeeklyProgressHook = ReturnType<typeof useWeeklyProgress>;
type RitualStatus = RitualState['status'];

/** The icon fronting the dark empty state: the Practice destination's own. */
const EMPTY_ICON = Flower2;
/** A large icon wants a lighter line than a row icon, or it reads as heavy. */
const EMPTY_ICON_STROKE = 1.5;

/**
 * Re-fetch the active practice whenever the screen regains focus. The
 * Practice tab stays mounted while the user pushes to the catalog / detail
 * screen to choose a practice; without this, returning would show the stale
 * selection (the selection saved fine — it just wasn't re-read). The first
 * focus is skipped because the hooks already fetch on mount, and the refresh
 * is silent so the current practice stays on screen while it reloads.
 */
function useFocusRefresh(refresh: (_opts?: { silent?: boolean }) => Promise<void>): void {
  const firstFocus = useRef(true);
  useFocusEffect(
    useCallback(() => {
      if (firstFocus.current) {
        firstFocus.current = false;
        return;
      }
      void refresh({ silent: true });
    }, [refresh]),
  );
}

interface PracticeTabsState {
  /** The tab on show and taking input -- the incoming one during a flip. */
  tab: PracticeTab;
  /** The tab fading out of an in-place flip, still mounted, or ``null``. */
  leaving: PracticeTab | null;
  /** The opacity each tab's surface is drawn at. */
  opacityOf: (_key: PracticeTab) => Animated.Value;
  setTab: (_next: PracticeTab) => void;
  openCatalogTab: () => void;
  onCatalogActivated: () => void;
}

/**
 * Owns the in-place Practice | Catalog tab, cross-fading every flip (#1952).
 * Activating a practice from the embedded catalog flips back to the player and
 * silently re-reads the active selection exactly once — no focus event fires
 * for an in-place flip, so the focus-refresh path never doubles the fetch, and
 * the catalog fading out stays mounted rather than remounting, so it does not
 * refetch either.
 */
function usePracticeTabs(refresh: ActivePracticeHook['refresh']): PracticeTabsState {
  const { tab, leaving, select, opacityOf } = useTabCrossFade<PracticeTab>('practice');
  const openCatalogTab = useCallback(() => {
    select('catalog');
  }, [select]);
  const onCatalogActivated = useCallback(() => {
    select('practice');
    void refresh({ silent: true });
  }, [select, refresh]);
  return { tab, leaving, opacityOf, setTab: select, openCatalogTab, onCatalogActivated };
}

interface QuickLaunchState {
  /** What a timed page would open as, or ``null`` when there is none to offer. */
  plan: WritingQuickLaunch | null;
  /** Opens that page. */
  begin: () => void;
}

/**
 * The route from a saved ``Journaling`` practice into a timed writing page.
 *
 * Two stages are in play and they are not the same number. The stage ON VIEW is
 * whatever the identity header's chip is showing, and it is where the selection
 * being launched lives. The stage OPENED is how far the writer's own calendar
 * has actually got, and it is what decides whether a session logged there would
 * be refused — so it is read from the programme rather than from the chip, which
 * the writer can move without moving their programme.
 */
function useQuickLaunch(active: ActivePracticeHook, userTimezone: string): QuickLaunchState {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const storeCurrentStage = useStageStore(selectCurrentStage);
  const openedStage = useDerivedCurrentStage(storeCurrentStage);
  const { practice, activeUserPractice, effectiveConfig } = active;
  const plan = useMemo(
    () => planQuickLaunch({ practice, activeUserPractice, effectiveConfig, openedStage }),
    [practice, activeUserPractice, effectiveConfig, openedStage],
  );
  const begin = useCallback(() => {
    if (plan === null) return;
    navigation.navigate('JournalEntry', {
      writingSession: { minutes: plan.minutes, userPracticeId: plan.userPracticeId },
      prefillTitle: morningPageTitle(todayInUserTZ(userTimezone)),
    });
  }, [plan, navigation, userTimezone]);
  return { plan, begin };
}

interface PracticeScreenModel extends PracticeTabsState {
  active: ActivePracticeHook;
  userTimezone: string;
  weekly: WeeklyProgressHook;
  onWriteReflection: (_args: { session: PracticeSessionResponse; insight: string | null }) => void;
  stageNumber: number;
  /** Whether `stageNumber` is a placeholder the screen must not present as fact. */
  stageUnconfirmed: boolean;
  onRetryStageLoad: () => void;
  sessionRef: React.Ref<ActiveRitualSessionHandle>;
  onStageChange: (_stage: number) => void;
  openConfigurator: () => void;
  drawer: ScreenDrawerState;
  hasActivePractice: boolean;
  status: RitualStatus;
  setStatus: (_next: RitualStatus) => void;
  showSwitcher: boolean;
  logSheetOpen: boolean;
  openLogSheet: () => void;
  closeLogSheet: () => void;
  quickLaunch: QuickLaunchState;
  detail: DetailOverlayState;
}

interface LogSheetState {
  logSheetOpen: boolean;
  openLogSheet: () => void;
  closeLogSheet: () => void;
}

/** Open/closed state for the manual-log sheet; the sheet owns its own form. */
function useLogSheet(): LogSheetState {
  const [logSheetOpen, setLogSheetOpen] = useState(false);
  const openLogSheet = useCallback(() => setLogSheetOpen(true), []);
  const closeLogSheet = useCallback(() => setLogSheetOpen(false), []);
  return { logSheetOpen, openLogSheet, closeLogSheet };
}

/** Wires every hook the player composes; the component below only renders. */
function usePracticeScreenModel(): PracticeScreenModel {
  const stage = useStageResolution();
  // A stage picked from the identity header's chip overrides the derived
  // stage locally; route params and the stage store stay untouched so other
  // screens keep their own resolution.
  const [stageOverride, setStageOverride] = useState<number | null>(null);
  const stageNumber = stageOverride ?? stage.stageNumber;
  const { userTimezone } = useAuth();
  const active = useActivePractice(stageNumber);
  const weekly = useWeeklyProgress();
  const onWriteReflection = useWriteReflection(active.effectiveName, active.practice);
  useFocusRefresh(active.refresh);
  const drawer = useScreenDrawer('Practice');
  const sessionRef = useRef<ActiveRitualSessionHandle>(null);
  const tabs = usePracticeTabs(active.refresh);
  const detail = useDetailOverlay(tabs.tab, tabs.onCatalogActivated, active.refresh);
  const logSheet = useLogSheet();
  const quickLaunch = useQuickLaunch(active, userTimezone);
  // Mirror of the engine status, lifted to screen level so the tab switcher
  // can hide while a session holds the screen (running or paused).
  const [status, setStatus] = useState<RitualStatus>('idle');
  const openConfigurator = useCallback(() => {
    sessionRef.current?.openConfigurator();
  }, []);
  const hasActivePractice = Boolean(
    active.activeUserPractice && active.practice && active.effectiveConfig,
  );
  return {
    ...tabs,
    ...logSheet,
    active,
    userTimezone,
    weekly,
    onWriteReflection,
    stageNumber,
    // A stage the user picked by hand is theirs, whatever the server managed
    // to say — so an override retires the notice along with the guess.
    stageUnconfirmed: stageOverride === null && stage.isUnconfirmed,
    onRetryStageLoad: stage.retry,
    sessionRef,
    onStageChange: setStageOverride,
    openConfigurator,
    drawer,
    hasActivePractice,
    status,
    setStatus,
    showSwitcher: status !== 'running' && status !== 'paused',
    quickLaunch,
    detail,
  };
}

interface PracticeScreenProps {
  /** Bind only to the clean qualified shared timer manager and creation form. */
  habitBindings?: PracticeHabitBindings;
}

/**
 * The Practice tab: the person's own practice, or — while a Return runs —
 * this week's metta in its place (#3973). The choice waits on the Return's
 * first read, so the tab never flashes the practice the Return replaces; the
 * person's own practice is never changed and is back once the arc ends.
 */
const PracticeScreen = (props: PracticeScreenProps = {}): React.JSX.Element => {
  const ret = useReturnPractice();
  if (!ret.loaded) {
    return (
      <PracticeShell>
        <LoadingView />
      </PracticeShell>
    );
  }
  if (ret.arc !== null && ret.week !== null) {
    return (
      <ReturnPracticeScreen
        {...props}
        arc={ret.arc}
        week={ret.week}
        satToday={ret.satToday}
        onSitComplete={ret.recordSit}
      />
    );
  }
  return <OwnPracticeScreen {...props} />;
};

/**
 * The screen shell: the umber ground under the top inset, and the light
 * overlay the threshold fade dissolves on focus over all of it.
 */
const PracticeShell = ({ children }: { children: React.ReactNode }): React.JSX.Element => {
  const { overlayOpacity } = useThresholdFade();
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.screen, { paddingTop: insets.top }]} testID="practice-screen-safe-area">
      {children}
      {/* top: -insets.top extends the fade up over the safe-area strip the
          shell pads for, so the whole ground dims together on focus. */}
      <Animated.View
        style={[styles.groundFade, { opacity: overlayOpacity, top: -insets.top }]}
        pointerEvents="none"
        testID="practice-ground-fade"
      />
    </View>
  );
};

/**
 * This week of a running Return in the player (#3973), with a drawer that
 * opens its details. No tab switcher: the catalog would change the person's
 * own practice, which waits until the arc ends. That practice is read only for
 * its linked habit: the metta sits in its place, so a sit fills the same week
 * and logs to the same habit (#4157, #4158).
 */
const ReturnPracticeScreen = ({
  habitBindings,
  ...props
}: ReturnPracticePlayerProps & PracticeScreenProps): React.JSX.Element => {
  const drawer = useScreenDrawer('Practice');
  const { userTimezone } = useAuth();
  const active = useActivePractice(useStageResolution().stageNumber);
  useFocusRefresh(active.refresh);
  const weekly = useWeeklyProgress();
  const sit = useNotedSit({
    arc: props.arc,
    timezone: userTimezone,
    record: props.onSitComplete,
    refreshWeek: weekly.refresh,
  });
  return (
    <PracticeShell>
      <ReturnPracticePlayer
        {...props}
        onSitComplete={sit.onSitComplete}
        renderFooter={(sitting) => (
          <ReturnPracticeRecord
            active={active}
            timezone={userTimezone}
            weekCount={weekly.count}
            sit={sit}
            sitting={sitting}
            bindings={habitBindings}
          />
        )}
      />
      <ScreenDrawer
        visible={drawer.isOpen}
        onClose={drawer.close}
        screenName="Practice"
        title="Practice"
      >
        <DrawerNavSection currentScreen="Practice" onNavigate={drawer.close} />
        <ReturnPracticeDrawer week={props.week} onClose={drawer.close} />
      </ScreenDrawer>
    </PracticeShell>
  );
};

/** The player for the person's own practice, with its catalog and drawer. */
const OwnPracticeScreen = ({ habitBindings }: PracticeScreenProps): React.JSX.Element => {
  const s = usePracticeScreenModel();
  const content = (
    <>
      <PracticeStage model={s} />
      <PracticeScreenOverlays model={s} />
    </>
  );
  const adoption = s.active.activeUserPractice;
  const practice = s.active.practice;
  const connectedContent =
    adoption && practice ? (
      <PracticeHabitConnection
        key={`${getActiveUserGeneration()}:${getActiveUser()}:${adoption.id}`}
        userPractice={adoption}
        practiceName={s.active.effectiveName ?? practice.name}
        timezone={s.userTimezone}
        bindings={habitBindings}
        onUpdated={s.active.updateActivePractice}
      >
        {content}
      </PracticeHabitConnection>
    ) : (
      content
    );
  return (
    <PracticeShell>
      {s.showSwitcher && (
        <PracticeCatalogSwitcher
          active={s.tab}
          onChange={s.setTab}
          tabRefs={{ practice: s.detail.landingRef }}
        />
      )}
      {connectedContent}
    </PracticeShell>
  );
};

/** The in-place tabs, in a fixed order so each keeps its own mount across a flip. */
const PRACTICE_TABS: readonly PracticeTab[] = ['practice', 'catalog'];

/**
 * The region under the switcher that the two tabs share.
 *
 * At rest it holds one surface, in flow, exactly as the old ternary did. During
 * a flip it holds both: the incoming one in flow, the leaving one stretched
 * over this stage -- not over the shell, so the fading surface never paints
 * across the switcher or the safe-area strip above it. Each tab is keyed by
 * name, so a re-flip mid-fade keeps the surface it returns to mounted, state
 * and all, rather than building a new one.
 */
const PracticeStage = ({ model }: { model: PracticeScreenModel }): React.JSX.Element => (
  <View style={styles.leaf} testID="practice-stage">
    {PRACTICE_TABS.filter((key) => key === model.tab || key === model.leaving).map((key) => (
      <CrossFadeLayer
        key={key}
        tabKey={key}
        leaving={key === model.leaving}
        opacity={model.opacityOf(key)}
      >
        <PracticeTabSurface tabKey={key} model={model} />
      </CrossFadeLayer>
    ))}
  </View>
);

interface CrossFadeLayerProps {
  tabKey: PracticeTab;
  leaving: boolean;
  opacity: Animated.Value;
  children: React.ReactNode;
}

/**
 * One tab's surface at its own opacity. A leaving surface is out of reach of
 * touch and assistive tech for the length of its fade; the incoming one takes
 * input from the first frame.
 */
const CrossFadeLayer = ({
  tabKey,
  leaving,
  opacity,
  children,
}: CrossFadeLayerProps): React.JSX.Element => (
  <Animated.View
    style={[leaving ? StyleSheet.absoluteFill : styles.leaf, { opacity }]}
    pointerEvents={leaving ? 'none' : 'auto'}
    testID={`practice-layer-${tabKey}`}
    {...decorativeHidden(leaving)}
  >
    {children}
  </Animated.View>
);

/** What each tab shows: the embedded catalog on its paper ground, or the player. */
const PracticeTabSurface = ({
  tabKey,
  model: s,
}: {
  tabKey: PracticeTab;
  model: PracticeScreenModel;
}): React.JSX.Element =>
  tabKey === 'catalog' ? (
    <View style={styles.catalogRegion} testID="practice-embedded-catalog">
      <PracticeCatalogList
        embedded
        initialStage={s.stageNumber}
        onActivated={s.onCatalogActivated}
        navigateToDetail={s.detail.openDetail}
        detailOpenerRef={s.detail.openerRef}
      />
    </View>
  ) : (
    <PracticeBody
      active={s.active}
      userTimezone={s.userTimezone}
      weekly={s.weekly}
      onWriteReflection={s.onWriteReflection}
      stageNumber={s.stageNumber}
      sessionRef={s.sessionRef}
      onStageChange={s.onStageChange}
      stageUnconfirmed={s.stageUnconfirmed}
      onRetryStageLoad={s.onRetryStageLoad}
      onCustomize={s.openConfigurator}
      status={s.status}
      onStatusChange={s.setStatus}
      onBrowseCatalog={s.openCatalogTab}
      quickLaunch={s.quickLaunch}
    />
  );

/**
 * The things that float above the player: the header drawer, the manual-log
 * sheet it opens, and the embedded catalog's in-place practice details.
 * Grouped so the screen's own render stays a readable description of the body
 * rather than a list of every layer.
 */
const PracticeScreenOverlays = ({ model }: { model: PracticeScreenModel }): React.JSX.Element => (
  <>
    <PracticeScreenDrawer
      drawer={model.drawer}
      hasActivePractice={model.hasActivePractice}
      practiceId={model.active.practice?.id}
      onCustomize={model.openConfigurator}
      onBrowseCatalog={model.openCatalogTab}
      sessionActive={!model.showSwitcher}
      onLogSession={model.openLogSheet}
    />
    <LogSheetHost model={model} />
    <PracticeDetailSheet
      practiceId={model.detail.practiceId}
      session={model.detail.session}
      onClose={model.detail.closeDetail}
      onAssigned={model.detail.onActivated}
      onCustomizeCopy={model.detail.onCustomizeCopy}
      restoreFocusTo={model.detail.openerRef}
    />
  </>
);

interface PracticeBodyProps {
  active: ActivePracticeHook;
  userTimezone: string;
  weekly: WeeklyProgressHook;
  onWriteReflection: (_args: { session: PracticeSessionResponse; insight: string | null }) => void;
  stageNumber: number;
  stageUnconfirmed: boolean;
  onRetryStageLoad: () => void;
  sessionRef: React.Ref<ActiveRitualSessionHandle>;
  onStageChange: (_stage: number) => void;
  onCustomize: () => void;
  status: RitualStatus;
  onStatusChange: (_next: RitualStatus) => void;
  onBrowseCatalog: () => void;
  quickLaunch: QuickLaunchState;
}

/**
 * The player region: an unconfirmed-stage notice, when there is one, above
 * whichever body state the practice fetch has settled on.
 *
 * The notice is a strip and not a screen, and that is the whole judgement in
 * this file. `ErrorView` below is the nearest existing surface and it is the
 * right one for its own case — when `useActivePractice` fails there is no
 * practice to put on the screen, so replacing the screen costs nothing. It is
 * the wrong one here: a stage number the app cannot confirm does not make the
 * practice underneath it unusable, and the floor of this product is that
 * someone who only wants to sit is never gated. So the failure is named where
 * it happened, with the way forward beside it, and the player keeps the screen.
 */
const PracticeBody = (props: PracticeBodyProps): React.JSX.Element => (
  <View style={styles.leaf}>
    {props.stageUnconfirmed && (
      <ContentContainer testID="practice-stage-notice-column">
        <UnconfirmedStageNotice stageNumber={props.stageNumber} onRetry={props.onRetryStageLoad} />
      </ContentContainer>
    )}
    <PracticeBodyState {...props} />
  </View>
);

// Selects the screen body for the current load state: a loading/error
// placeholder, the active player, or the empty state when no practice is set.
// The screen shell owns the umber ground and the top inset; each leaf keeps
// only the bottom inset.
const PracticeBodyState = (props: PracticeBodyProps): React.JSX.Element => {
  const { active } = props;
  if (active.isLoading) return <LoadingView />;
  if (active.error && !active.activeUserPractice) {
    return <ErrorView error={active.error} onRetry={active.refresh} />;
  }
  if (active.activeUserPractice && active.practice && active.effectiveConfig) {
    return (
      <ActiveSessionView
        userPractice={active.activeUserPractice}
        practiceName={active.practice.name}
        effectiveName={active.effectiveName}
        effectiveConfig={active.effectiveConfig}
        userTimezone={props.userTimezone}
        weekly={props.weekly}
        onUserPracticeUpdated={active.updateActivePractice}
        onWriteReflection={props.onWriteReflection}
        stageNumber={props.stageNumber}
        sessionRef={props.sessionRef}
        onStageChange={props.onStageChange}
        onCustomize={props.onCustomize}
        status={props.status}
        onStatusChange={props.onStatusChange}
        quickLaunch={props.quickLaunch}
      />
    );
  }
  return <EmptyStateView onBrowseCatalog={props.onBrowseCatalog} />;
};

interface PracticeScreenDrawerProps {
  drawer: ScreenDrawerState;
  hasActivePractice: boolean;
  practiceId?: number;
  onCustomize: () => void;
  onBrowseCatalog: () => void;
  sessionActive: boolean;
  onLogSession: () => void;
}

// The header drawer: catalog/customize/log/details/create actions in the
// active state, browse/create when empty. Kept as its own component so the
// screen's render stays small and the drawer wiring lives in one place.
const PracticeScreenDrawer = ({
  drawer,
  hasActivePractice,
  practiceId,
  onCustomize,
  onBrowseCatalog,
  sessionActive,
  onLogSession,
}: PracticeScreenDrawerProps): React.JSX.Element => {
  const habitController = usePracticeHabitSession();
  return (
    <ScreenDrawer
      visible={drawer.isOpen}
      onClose={drawer.close}
      screenName="Practice"
      title="Practice"
    >
      <DrawerNavSection currentScreen="Practice" onNavigate={drawer.close} />
      <PracticeDrawer
        hasActivePractice={hasActivePractice}
        practiceId={practiceId}
        onCustomize={onCustomize}
        onBrowseCatalog={onBrowseCatalog}
        sessionActive={sessionActive}
        onLogSession={onLogSession}
        onLinkHabit={habitController?.openPicker}
        onClose={drawer.close}
      />
    </ScreenDrawer>
  );
};

/**
 * Mounts the manual-log sheet only once a practice is actually resolved.
 *
 * Both values are needed and neither can be invented: the sheet posts against
 * `activeUserPractice.id`, and it seeds its minutes field from the practice's
 * own declared length rather than a made-up default.
 */
const LogSheetHost = ({ model }: { model: PracticeScreenModel }): React.JSX.Element | null => {
  const habitController = usePracticeHabitSession();
  const { activeUserPractice, practice, effectiveName } = model.active;
  if (!activeUserPractice || !practice) return null;
  return (
    <LogPracticeSessionSheet
      visible={model.logSheetOpen}
      userPracticeId={activeUserPractice.id}
      practiceName={effectiveName ?? practice.name}
      defaultDurationMinutes={practice.default_duration_minutes}
      userTimezone={model.userTimezone}
      onClose={model.closeLogSheet}
      onSessionApply={model.weekly.increment}
      onSessionRollback={model.weekly.decrement}
      onSessionCommitted={() => void model.weekly.refresh()}
      onSessionConfirmed={habitController?.onConfirmed}
    />
  );
};

/**
 * Button-shaped entry point to the embedded Catalog tab — the empty state's
 * single CTA, styled for the dark player ground.
 */
const CatalogButton = ({
  onPress,
  label,
  testID,
}: {
  onPress: () => void;
  label: string;
  testID: string;
}): React.JSX.Element => (
  <TouchableOpacity
    style={styles.browseCatalog}
    onPress={onPress}
    accessibilityRole="button"
    accessibilityLabel={label}
    testID={testID}
  >
    <Text style={styles.browseCatalogText}>{label}</Text>
  </TouchableOpacity>
);

interface ActiveSessionViewProps {
  userPractice: NonNullable<ActivePracticeHook['activeUserPractice']>;
  practiceName: string;
  effectiveName: string | null;
  effectiveConfig: NonNullable<ActivePracticeHook['effectiveConfig']>;
  userTimezone: string;
  weekly: WeeklyProgressHook;
  onUserPracticeUpdated: ActivePracticeHook['updateActivePractice'];
  onWriteReflection: (_args: { session: PracticeSessionResponse; insight: string | null }) => void;
  stageNumber: number;
  sessionRef?: React.Ref<ActiveRitualSessionHandle>;
  onStageChange: (_stage: number) => void;
  onCustomize: () => void;
  status: RitualStatus;
  onStatusChange: (_next: RitualStatus) => void;
  quickLaunch: QuickLaunchState;
}

// The player layout: the identity header sits in the top region, the session
// floats centered in the flexible middle, and the weekly footer lands at the
// foot inside the safe area. A scroller wraps that body so a viewport too
// short for the ring (laptop web) can still reach Begin and the stage chip;
// its content container owns the single grow, so on a tall viewport the body
// still stretches and the layout is pixel-identical to the fixed one it
// replaced. The weekly footer scrolls with the content rather than being
// pinned — it is ambient information, not a control, and pinning it would
// permanently spend the very pixels this screen is short of. The engine status
// routes up through onStatusChange so the screen shell can gate its switcher;
// the identity header collapses off the same status while a session holds
// the screen (running or paused).
const ActiveSessionView = (props: ActiveSessionViewProps): React.JSX.Element => {
  const habitController = usePracticeHabitSession();
  const insets = useSafeAreaInsets();
  return (
    <View style={styles.leaf}>
      <ContentContainer fill>
        <ScrollView
          style={styles.playerScroll}
          contentContainerStyle={styles.playerScrollContent}
          testID="practice-player-scroll"
        >
          <View
            style={[styles.playerBody, { paddingBottom: insets.bottom }]}
            testID="practice-screen"
          >
            <PracticeIdentityHeader
              stageNumber={props.stageNumber}
              ritualName={props.effectiveName ?? props.practiceName}
              collapsed={props.status === 'running' || props.status === 'paused'}
              onCustomize={props.onCustomize}
              onStageChange={props.onStageChange}
            />
            <QuickLaunchWriting plan={props.quickLaunch.plan} onBegin={props.quickLaunch.begin} />
            {props.status !== 'running' && props.status !== 'paused' && (
              <PracticeHabitSessionControls />
            )}
            <View style={styles.sessionRegion} testID="practice-session-region">
              <ActiveRitualSession
                key={`practice-${props.userPractice.id}`}
                ref={props.sessionRef}
                userPractice={props.userPractice}
                effectiveName={props.effectiveName ?? props.practiceName}
                effectiveConfig={props.effectiveConfig}
                userTimezone={props.userTimezone}
                onSessionApply={props.weekly.increment}
                onSessionRollback={props.weekly.decrement}
                onSessionCommitted={() => void props.weekly.refresh()}
                onSessionConfirmed={habitController?.onConfirmed}
                onUserPracticeUpdated={props.onUserPracticeUpdated}
                onWriteReflection={props.onWriteReflection}
                onStatusChange={props.onStatusChange}
              />
            </View>
            <WeeklyProgress count={props.weekly.count} />
          </View>
        </ScrollView>
      </ContentContainer>
    </View>
  );
};

/**
 * `UnconfirmedStageNotice` — what the screen says when the stage load has been
 * spent and left it with nothing.
 *
 * The old behaviour was to say nothing and render stage 1, which is a claim
 * about the person that the app has no basis for. This names the number as a
 * placeholder instead, and offers the deliberate retry that the one-attempt
 * guard otherwise leaves the user without. It sits above the player rather
 * than in place of it — see `PracticeBody`.
 */
const UnconfirmedStageNotice = ({
  stageNumber,
  onRetry,
}: {
  stageNumber: number;
  onRetry: () => void;
}): React.JSX.Element => (
  <View
    style={styles.stageNotice}
    testID="practice-stage-unconfirmed"
    accessibilityRole="alert"
    accessibilityLiveRegion="polite"
  >
    <Text style={styles.stageNoticeText} testID="practice-stage-unconfirmed-body">
      {`We couldn't reach your stages, so this is stage ${stageNumber} as a placeholder — not necessarily where you are. You can still sit with what's here.`}
    </Text>
    <TouchableOpacity
      onPress={onRetry}
      style={styles.stageNoticeRetry}
      accessibilityRole="button"
      accessibilityLabel="Try again"
      testID="practice-stage-retry"
    >
      <Text style={styles.stageNoticeRetryText}>Try again</Text>
    </TouchableOpacity>
  </View>
);

interface EmptyStateViewProps {
  onBrowseCatalog: () => void;
}

// Calm dark empty state when no practice is set for the stage: the catalog is
// the single place to choose one, so this is just a prompt + one CTA that
// flips to the embedded Catalog tab. Rendered by hand (not the shared
// EmptyState) because that component paints its own opaque light surface,
// which would break the full-bleed dark player.
const EmptyStateView = ({ onBrowseCatalog }: EmptyStateViewProps): React.JSX.Element => {
  const insets = useSafeAreaInsets();
  return (
    <View style={styles.leaf}>
      <ContentContainer fill>
        <View
          style={[styles.emptyState, { paddingBottom: insets.bottom }]}
          testID="practice-empty-state"
        >
          <Glyph icon={EMPTY_ICON} textStyle={styles.emptyGlyph} strokeWidth={EMPTY_ICON_STROKE} />
          <Text style={styles.emptyTitle} accessibilityRole="header">
            No practice yet
          </Text>
          <Text style={styles.emptyBody}>No practice set for this stage yet.</Text>
          <CatalogButton
            onPress={onBrowseCatalog}
            label="Browse practices"
            testID="browse-catalog-button"
          />
        </View>
      </ContentContainer>
    </View>
  );
};

interface StageResolution {
  /** The stage the player is showing. */
  stageNumber: number;
  /**
   * Whether that number is a placeholder rather than an answer.
   *
   * The store's ``currentStage`` is the one source that answers even when it
   * has been told nothing — it begins at 1 — so once the single automatic load
   * is spent and the store still holds no stages, a number that came from
   * nowhere else is a default the screen would otherwise present as this
   * person's own stage. A route param and the device's program anchor each
   * name a stage without needing the server, so neither is a guess; a failed
   * load and a load that came back empty leave the screen equally uninformed,
   * which is why this turns on the absence of stages rather than on ``error``.
   */
  isUnconfirmed: boolean;
  /** The deliberate second attempt. The automatic one stays at one per session. */
  retry: () => void;
}

function useStageResolution(): StageResolution {
  const route = useAppRoute<'Practice'>();
  const storeCurrentStage = useStageStore(selectCurrentStage);
  const storeStages = useStageStore(selectStages);
  const loading = useStageStore(selectStagesLoading);
  const error = useStageStore(selectStagesError);
  const hasAttempted = useStageStore(selectStagesAttempted);
  const programAnchor = useProgramStore(selectProgramStartDate);
  // Master-date wiring: when the user has set a program start date, derive
  // the active stage from ``today - programStartDate`` so the screen tracks
  // real elapsed time rather than the server's count-based current stage.
  // Falls back to the store value when no anchor is set.
  const derivedCurrentStage = useDerivedCurrentStage(storeCurrentStage);
  // One automatic attempt per session: a load that fails — or succeeds with an
  // empty list — lands back on this guard's shape, so only the store's recorded
  // attempt stops it re-firing. Every later attempt is user-initiated; the
  // store's logout ``reset`` clears the flag and re-arms the cold start.
  useEffect(() => {
    if (storeStages.length === 0 && !loading && !error && !hasAttempted) {
      void stageService.loadStages();
    }
  }, [storeStages.length, loading, error, hasAttempted]);
  // ``loadStages`` cannot re-arm the automatic path: ``markAttempted`` only
  // ever sets the flag, and nothing but the logout ``reset`` clears it.
  const retry = useCallback(() => void stageService.loadStages(), []);
  const askedFor = route.params?.stageNumber;
  return {
    stageNumber: askedFor ?? derivedCurrentStage,
    // ``!loading`` keeps the notice off the cold start: the attempt is recorded
    // at request time, so without it the first paint would announce a failure
    // that has not happened yet.
    isUnconfirmed:
      askedFor === undefined &&
      programAnchor === null &&
      hasAttempted &&
      !loading &&
      storeStages.length === 0,
    retry,
  };
}

function useWriteReflection(
  effectiveName: string | null,
  practice: ActivePracticeHook['practice'],
): (_args: { session: PracticeSessionResponse; insight: string | null }) => void {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  // Opens the long-form entry screen pre-linked to this session; the captured
  // insight still lives on the server-side ``practice_session.insight`` column
  // (ritual-04), queryable alongside the session.
  return useCallback(
    ({ session }) => {
      const name = effectiveName ?? practice?.name ?? 'Practice';
      navigation.navigate('JournalEntry', {
        practiceSessionId: session.id,
        userPracticeId: session.user_practice_id,
        prefillTitle: `After ${name}`,
      });
    },
    [effectiveName, practice, navigation],
  );
}

const LoadingView = (): React.JSX.Element => {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.centered, { paddingBottom: insets.bottom }]} testID="practice-loading">
      <ActivityIndicator size="large" color={accentDark.primary} />
    </View>
  );
};

const ErrorView = ({
  error,
  onRetry,
}: {
  error: string;
  onRetry: () => Promise<void> | void;
}): React.JSX.Element => {
  const insets = useSafeAreaInsets();
  return (
    <View style={[styles.centered, { paddingBottom: insets.bottom }]} testID="practice-error">
      <Text style={styles.errorText}>{error}</Text>
      <TouchableOpacity
        style={styles.retryButton}
        onPress={() => void onRetry()}
        accessibilityRole="button"
        accessibilityLabel="Retry"
        testID="retry-button"
      >
        <Text style={styles.retryButtonText}>Retry</Text>
      </TouchableOpacity>
    </View>
  );
};

const styles = StyleSheet.create({
  // The screen shell: single owner of the umber ground and the top inset.
  screen: { flex: 1, backgroundColor: showcase.canvas },
  // The light overlay the threshold fade dissolves on focus (top comes inline).
  groundFade: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: surface.canvas,
  },
  // The embedded catalog fills the region under the switcher and paints the
  // light paper ground the catalog list is designed for.
  catalogRegion: { flex: 1, backgroundColor: surface.canvas },
  // Leaf wrappers fill the shell without repainting its ground.
  leaf: { flex: 1 },
  playerScroll: { flex: 1 },
  // Invariant: growth chains down this body as `flexGrow`, never `flex`.
  // Every level needs it -- each relays surplus height to the next, so the
  // session still centers on a tall viewport -- and `flex` would zero the
  // basis, collapsing contentSize to the viewport so nothing could scroll.
  playerScrollContent: { flexGrow: 1 },
  playerBody: { flexGrow: 1, padding: SPACING.md },
  // The flexible middle: the session settles centered between the identity
  // header's top region and the weekly footer.
  sessionRegion: { flexGrow: 1, justifyContent: 'center' },
  // The unconfirmed-stage strip: outlined rather than filled, so it reads as a
  // note on the umber ground instead of an alarm competing with the player.
  stageNotice: {
    borderColor: onShowcase.muted,
    borderRadius: BORDER_RADIUS.md,
    borderWidth: StyleSheet.hairlineWidth,
    marginHorizontal: SPACING.md,
    marginTop: SPACING.md,
    padding: SPACING.md,
  },
  stageNoticeText: { ...editorialType.note, color: onShowcase.soft },
  stageNoticeRetry: {
    alignSelf: 'flex-start',
    justifyContent: 'center',
    marginTop: SPACING.sm,
    minHeight: touchTarget.minimum,
    paddingHorizontal: SPACING.sm,
  },
  stageNoticeRetryText: { ...editorialType.action, color: accentDark.primary },
  centered: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: SPACING.xxl,
  },
  errorText: {
    color: onShowcase.primary,
    fontSize: 16,
    textAlign: 'center',
    marginBottom: SPACING.lg,
  },
  retryButton: {
    backgroundColor: accent.primary,
    borderRadius: BORDER_RADIUS.md,
    paddingVertical: SPACING.sm,
    paddingHorizontal: SPACING.xl,
  },
  retryButtonText: { color: accent.onPrimary, fontWeight: '600' },
  emptyState: {
    flex: 1,
    justifyContent: 'center',
    alignItems: 'center',
    padding: SPACING.xxl,
  },
  emptyGlyph: { fontSize: 48, marginBottom: SPACING.lg, color: onShowcase.soft },
  emptyTitle: { ...editorialType.display, color: onShowcase.primary, marginBottom: SPACING.sm },
  emptyBody: {
    ...editorialType.note,
    color: onShowcase.soft,
    textAlign: 'center',
    marginBottom: SPACING.xl,
  },
  browseCatalog: {
    paddingVertical: SPACING.sm,
    paddingHorizontal: SPACING.lg,
    borderRadius: BORDER_RADIUS.md,
    borderWidth: 1,
    borderColor: accentDark.primary,
    alignItems: 'center',
    justifyContent: 'center',
    minHeight: touchTarget.minimum,
  },
  // fontSize 16 mirrors retryButtonText above (the app has no static type token;
  // typography() is viewport-responsive) so the two buttons stay visually aligned.
  browseCatalogText: { color: accentDark.primary, fontWeight: '600', fontSize: 16 },
});

export default PracticeScreen;
