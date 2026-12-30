import React, { useCallback, useRef, useState } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import type { NativeScrollEvent, NativeSyntheticEvent } from 'react-native';
import { SafeAreaView } from 'react-native-safe-area-context';

import { PILLAR_ICON_COLOR, welcomeStyles as s } from './Welcome.styles';
import {
  RETURNING_SCREENS_STEP,
  WELCOME_PANELS,
  WELCOME_SCREENS_STEP,
  type WelcomePanel,
  type WelcomePillarName,
} from './welcomeContent';
import { WELCOME_PILLAR_ICONS } from './welcomePillarIcons';
import { WelcomeDoneStep, WelcomeScreensStep } from './WelcomeSteps';

import { decorativeHidden } from '@/components/a11yHidden';
import { NAV_ICON_SIZE, NAV_ICON_STROKE } from '@/components/drawer';
import { CalloutBand } from '@/components/layout/CalloutBand';
import { ShowcaseCard } from '@/components/layout/ShowcaseCard';
import useResponsive from '@/design/useResponsive';
import { ALL_SCREENS_ON, type ScreenFlag, type ScreenFlags } from '@/features/Depth/screens';
import { useReducedMotion } from '@/hooks/useReducedMotion';

interface PanelProps {
  panel: WelcomePanel;
  index: number;
  width: number;
}

/** A pillar's drawer icon, as decoration beside its name. */
const PillarIcon = ({ name }: { name: WelcomePillarName }): React.JSX.Element => {
  const Icon = WELCOME_PILLAR_ICONS[name];
  return (
    <Icon
      {...decorativeHidden()}
      color={PILLAR_ICON_COLOR}
      size={NAV_ICON_SIZE}
      strokeWidth={NAV_ICON_STROKE}
    />
  );
};

/** A single editorial panel rendered as a ShowcaseCard hero. */
const WelcomePanelView = ({ panel, index, width }: PanelProps): React.JSX.Element => (
  <ScrollView
    style={[s.panel, { width }]}
    contentContainerStyle={s.panelContent}
    nestedScrollEnabled
    testID={`welcome-panel-${index}`}
  >
    <ShowcaseCard>
      <View style={s.hero}>
        <Text style={s.eyebrow}>{panel.eyebrow}</Text>
        <Text style={s.title} accessibilityRole="header">
          {panel.title}
        </Text>
        <Text style={s.body}>{panel.body}</Text>
        {panel.pillars ? (
          <View style={s.pillars}>
            {panel.pillars.map(({ name }) => (
              <View key={name} style={s.pillarRow}>
                <PillarIcon name={name} />
                <Text style={s.pillarName}>{name}</Text>
              </View>
            ))}
          </View>
        ) : null}
        {panel.note ? (
          <Text style={s.note} testID="welcome-privacy-note">
            {panel.note}
          </Text>
        ) : null}
      </View>
    </ShowcaseCard>
  </ScrollView>
);

interface DotsProps {
  count: number;
  active: number;
}

/** Test hook for the pager dots, which assistive tech skips. */
export const WELCOME_PAGER_DOTS_TEST_ID = 'welcome-pager-dots';

/**
 * Page-position indicator; non-interactive so paging stays the single seam.
 * Decorative, so hidden from every screen reader -- the web's included.
 */
const PagerDots = ({ count, active }: DotsProps): React.JSX.Element => (
  <View style={s.dots} {...decorativeHidden()} testID={WELCOME_PAGER_DOTS_TEST_ID}>
    {Array.from({ length: count }, (_, i) => (
      <View key={i} style={[s.dot, i === active ? s.dotActive : undefined]} />
    ))}
  </View>
);

/** Persistent Skip affordance shown on every panel. */
const SkipButton = ({
  onSkip,
  label,
}: {
  onSkip: () => void;
  label: string;
}): React.JSX.Element => (
  <View style={s.header}>
    <Pressable
      onPress={onSkip}
      style={s.skip}
      accessibilityRole="button"
      accessibilityLabel={label}
      testID="welcome-skip"
    >
      <Text style={s.skipLabel}>Skip</Text>
    </Pressable>
  </View>
);

interface FooterProps {
  page: number;
  isLast: boolean;
  onNext: () => void;
  onChooseScreens: () => void;
}

/** Page dots plus the contextual Next / Choose-your-screens control. */
const WelcomeFooter = ({
  page,
  isLast,
  onNext,
  onChooseScreens,
}: FooterProps): React.JSX.Element => (
  <View style={s.footer}>
    <PagerDots count={WELCOME_PANELS.length} active={page} />
    {isLast ? (
      <CalloutBand
        label="Choose your screens"
        onPress={onChooseScreens}
        accessibilityLabel="Choose your screens"
        testID="welcome-choose-screens"
      />
    ) : (
      <Pressable
        onPress={onNext}
        style={s.nextButton}
        accessibilityRole="button"
        accessibilityLabel="Next panel"
        testID="welcome-next"
      >
        <Text style={s.nextLabel}>Next</Text>
      </Pressable>
    )}
  </View>
);

interface Pager {
  page: number;
  width: number;
  scrollRef: React.RefObject<ScrollView | null>;
  onScroll: (e: NativeSyntheticEvent<NativeScrollEvent>) => void;
  goNext: () => void;
}

/**
 * Reduced-motion-safe horizontal paging state for the welcome panels.
 *
 * ``width`` here is the shared ``contentWidth`` cap, not the raw viewport: the
 * walkthrough renders inside a column of that width, so it is also the width the
 * pager scrolls. Panel size, offset -> page and the programmatic ``scrollTo``
 * stride all read this one number, because a panel capped while paging still
 * divided by the window would settle between panels on a wide screen.
 */
const useWelcomePager = (): Pager => {
  const { contentWidth: width } = useResponsive();
  const reduced = useReducedMotion();
  const scrollRef = useRef<ScrollView>(null);
  const [page, setPage] = useState(0);
  const lastIndex = WELCOME_PANELS.length - 1;

  const onScroll = useCallback(
    (e: NativeSyntheticEvent<NativeScrollEvent>) => {
      setPage(Math.round(e.nativeEvent.contentOffset.x / Math.max(width, 1)));
    },
    [width],
  );

  const goNext = useCallback(() => {
    const next = Math.min(page + 1, lastIndex);
    setPage(next);
    scrollRef.current?.scrollTo({ x: next * width, animated: !reduced });
  }, [page, lastIndex, width, reduced]);

  return { page, width, scrollRef, onScroll, goNext };
};

/** Where the reader is: the editorial panels, the screen chooser, or the closing step. */
type WelcomeStage = 'panels' | 'screens' | 'done';

export interface WelcomeScreenProps {
  /**
   * Persist the flag and dismiss the welcome; fired once. Begin hands over the
   * chooser's six screen choices (#4017) for the gate to save. Skip leads to the
   * same closing step, so it too names where in Settings the screens live, and
   * its Begin hands over ``null``: the defaults are kept and no choices written.
   */
  onComplete: (_choices: ScreenFlags | null) => void;
  /**
   * ``first-run`` (the default) opens on the editorial panels. ``returning``
   * is the chooser offered once to an account that saw the welcome before the
   * chooser existed (#4047 follow-up): it opens straight on the chooser, with
   * copy for someone already here, and its Skip keeps the account as it is.
   */
  variant?: WelcomeVariant;
  /** Where the switches start: every screen on unless the account already chose. */
  initialChoices?: ScreenFlags;
}

/** Which welcome this is: the full first run, or the chooser on its own. */
export type WelcomeVariant = 'first-run' | 'returning';

/**
 * The chooser's draft, whether the reader skipped, and the dismissal latched so
 * a double tap completes once.
 */
const useWelcomeFlow = (
  onComplete: WelcomeScreenProps['onComplete'],
  firstStage: WelcomeStage,
  initialChoices: ScreenFlags,
) => {
  const [stage, setStage] = useState<WelcomeStage>(firstStage);
  const [choices, setChoices] = useState<ScreenFlags>(initialChoices);
  const [skipped, setSkipped] = useState(false);
  const dismissed = useRef(false);
  const dismiss = useCallback(
    (result: ScreenFlags | null) => {
      if (dismissed.current) return;
      dismissed.current = true;
      onComplete(result);
    },
    [onComplete],
  );
  const choose = useCallback((flag: ScreenFlag, value: boolean) => {
    setChoices((current) => ({ ...current, [flag]: value }));
  }, []);
  const skip = useCallback(() => {
    setSkipped(true);
    setStage('done');
  }, []);
  const begin = useCallback(() => dismiss(skipped ? null : choices), [dismiss, skipped, choices]);
  return { stage, setStage, choices, choose, skip, begin };
};

/** The editorial panels and their pager footer. */
const WelcomePanels = ({ onChooseScreens }: { onChooseScreens: () => void }): React.JSX.Element => {
  const { page, width, scrollRef, onScroll, goNext } = useWelcomePager();
  return (
    <>
      <ScrollView
        ref={scrollRef}
        horizontal
        pagingEnabled
        showsHorizontalScrollIndicator={false}
        onMomentumScrollEnd={onScroll}
        testID="welcome-pager"
      >
        {WELCOME_PANELS.map((panel, index) => (
          <WelcomePanelView key={panel.title} panel={panel} index={index} width={width} />
        ))}
      </ScrollView>
      <WelcomeFooter
        page={page}
        isLast={page === WELCOME_PANELS.length - 1}
        onNext={goNext}
        onChooseScreens={onChooseScreens}
      />
    </>
  );
};

/**
 * The program welcome (#836): a swipeable editorial intro to the 36-week
 * journey, then (#4017) a chooser for which of the six screens to keep and a
 * closing step naming where in Settings to change them later. Paging works with
 * or without animation (reduced-motion-safe). Skip sits on every panel and on
 * the chooser and keeps the defaults, but still passes through the closing step
 * so every way out names where in Settings the screens can be changed. Begin
 * there hands over the choices (or none, after Skip) and lands the user on the
 * first screen they kept, latched so a rapid double-tap persists only once.
 */
export const WelcomeScreen = ({
  onComplete,
  variant = 'first-run',
  initialChoices = ALL_SCREENS_ON,
}: WelcomeScreenProps): React.JSX.Element => {
  const { contentWidth: width } = useResponsive();
  const returning = variant === 'returning';
  const { stage, setStage, choices, choose, skip, begin } = useWelcomeFlow(
    onComplete,
    returning ? 'screens' : 'panels',
    initialChoices,
  );

  return (
    <SafeAreaView style={s.ground} testID="welcome-screen">
      <View style={[s.column, { width }]} testID="welcome-column">
        {stage === 'done' ? null : (
          <SkipButton
            onSkip={skip}
            label={returning ? 'Skip choosing screens' : 'Skip the welcome'}
          />
        )}
        {stage === 'panels' ? <WelcomePanels onChooseScreens={() => setStage('screens')} /> : null}
        {stage === 'screens' ? (
          <WelcomeScreensStep
            step={returning ? RETURNING_SCREENS_STEP : WELCOME_SCREENS_STEP}
            choices={choices}
            onChange={choose}
            onContinue={() => setStage('done')}
          />
        ) : null}
        {stage === 'done' ? <WelcomeDoneStep onBegin={begin} /> : null}
      </View>
    </SafeAreaView>
  );
};

export default WelcomeScreen;
