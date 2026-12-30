/** Prompts: current invitations, import notices, quiet recovery, and history in one scroll. */
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import React, { useCallback, useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import ImportNoticeStack from './ImportNoticeStack';
import JournalPrimaryInvitation from './JournalPrimaryInvitation';
import {
  NotificationPresenceProvider,
  usePresenceTally,
  type NotificationSlot,
  type PresenceTally,
} from './notificationPresence';
import PromptHistoryList from './PromptHistoryList';
import StagePromptSection, {
  useOpenStagePrompt,
  useStagePromptPlace,
  useStagePrompts,
  visibleStagePromptCount,
  type StagePromptsBand,
} from './StagePromptSection';
import StatTileRow from './StatTileRow';
import SupportAccessNotice from './SupportAccessNotice';
import VoiceReadinessBand from './VoiceReadinessBand';

import type { PromptDetail, StagePromptDetail } from '@/api';
import { DrawerNavSection, ScreenDrawer, useScreenDrawer } from '@/components/drawer';
import { ScreenScaffold } from '@/components/layout/ScreenScaffold';
import { editorialType, ink, rhythm } from '@/design/tokens';
import DepthGate from '@/features/Depth/DepthGate';
import InvitationStack from '@/features/Invitations/InvitationStack';
import ReturnStack from '@/features/Return/ReturnStack';
import { useFocusRefreshKey } from '@/hooks/useFocusRefreshKey';
import type { RootStackParamList } from '@/navigation/RootStack';

/** The section headings, plain words in the order the sections stack. */
export const NOTIFICATION_CENTER_HEADINGS = {
  supportAccess: 'Support access',
  today: 'Today',
  corpus: 'Your Corpus',
  writing: 'Writing invitations',
  return: 'Return',
  invitations: 'Invitations',
  prompts: "This week's prompts",
  voice: 'Your voice',
} as const;

/** Said once when no item waits — a fact, not an achievement and not a nudge. */
export const NOTIFICATION_CENTER_EMPTY = 'Nothing waiting.';

/**
 * How long the screen lets its sections load before "Nothing waiting." may
 * show. Every section starts empty while its read is in flight, so without a
 * pause the note would greet a writer with items on the way and then vanish
 * under them. Long enough for the shelf's ordinary reads; a slower network
 * still sees the note only once it has been true for this long. Returning to
 * the screen starts the wait again, because the sections load again.
 */
export const EMPTY_SETTLE_MS = 1500;

type CenterNavigation = NativeStackNavigationProp<RootStackParamList>;

/**
 * False until ``ms`` has passed since this ``visit`` began. Each return re-reads
 * the sections, which start empty again, so it gets a window of its own (#3488);
 * comparing visits drops the last one's answer in the same render the new one starts.
 */
function useSettled(ms: number, visit: number): boolean {
  const [settledVisit, setSettledVisit] = useState<number | null>(null);
  useEffect(() => {
    const timer = setTimeout(() => setSettledVisit(visit), ms);
    return () => clearTimeout(timer);
  }, [ms, visit]);
  return settledVisit === visit;
}

/** A section heading, rendered only while its section has something to show. */
function SectionHeading({
  shown,
  title,
}: {
  shown: boolean;
  title: string;
}): React.JSX.Element | null {
  if (!shown) return null;
  return (
    <Text style={styles.sectionHeading} accessibilityRole="header">
      {title}
    </Text>
  );
}

/** A reporting section beneath its heading. */
function Section({
  slot,
  visible,
  children,
}: {
  slot: Exclude<NotificationSlot, 'earlyReview'>;
  visible: (_slot: NotificationSlot) => boolean;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <View testID={`journal-notification-section-${slot}`}>
      <SectionHeading shown={visible(slot)} title={NOTIFICATION_CENTER_HEADINGS[slot]} />
      {children}
    </View>
  );
}

/**
 * First among the sections, because it is the one item about who may read the
 * writer's Corpus: support access asked for, or open now (#3887).
 */
function SupportAccessSlot({
  visible,
  refreshKey,
}: {
  visible: (_slot: NotificationSlot) => boolean;
  refreshKey: number;
}): React.JSX.Element {
  return (
    <Section slot="supportAccess" visible={visible}>
      <SupportAccessNotice key={refreshKey} />
    </Section>
  );
}

/**
 * The day's counters, then what a finished upload run left (#3878): news of
 * the writer's own import, so it sits just under them.
 */
function TodaySections({
  tally,
  refreshKey,
}: {
  tally: PresenceTally;
  refreshKey: number;
}): React.JSX.Element {
  return (
    <>
      <Section slot="today" visible={tally.isVisible}>
        <StatTileRow />
      </Section>
      <Section slot="corpus" visible={tally.isVisible}>
        <ImportNoticeStack refreshKey={refreshKey} />
      </Section>
    </>
  );
}

function CurrentSections({
  navigation,
  tally,
  stagePrompts,
  openPrompt,
  refreshKey,
}: {
  navigation: CenterNavigation;
  tally: PresenceTally;
  stagePrompts: StagePromptsBand;
  openPrompt: (_prompt: StagePromptDetail) => void;
  refreshKey: number;
}): React.JSX.Element {
  const beginPage = useCallback(
    (prefillTitle: string) => navigation.navigate('JournalEntry', { prefillTitle }),
    [navigation],
  );
  const promptsShown = stagePrompts.stage !== null && stagePrompts.stage.prompts.length > 0;
  return (
    <>
      <SupportAccessSlot visible={tally.isVisible} refreshKey={refreshKey} />
      <TodaySections tally={tally} refreshKey={refreshKey} />
      <Section
        slot="writing"
        visible={(slot) => tally.isVisible(slot) || tally.isVisible('earlyReview')}
      >
        <JournalPrimaryInvitation onBeginPage={beginPage} />
      </Section>
      <Section slot="return" visible={tally.isVisible}>
        {/* Return is a way back into habits, so a declined habits ring quiets
              it here exactly as on the home (#3073). */}
        <DepthGate ring="habits">
          <ReturnStack key={refreshKey} />
        </DepthGate>
      </Section>
      <Section slot="invitations" visible={tally.isVisible}>
        <InvitationStack key={refreshKey} />
      </Section>
      <View testID="journal-notification-section-prompts">
        <SectionHeading shown={promptsShown} title={NOTIFICATION_CENTER_HEADINGS.prompts} />
        <StagePromptSection band={stagePrompts} onOpen={openPrompt} />
      </View>
      <Section slot="voice" visible={tally.isVisible}>
        <VoiceReadinessBand key={refreshKey} />
      </Section>
    </>
  );
}

function NotificationCenterScreen(): React.JSX.Element {
  const navigation = useNavigation<CenterNavigation>();
  const drawer = useScreenDrawer('Prompts');
  const refreshKey = useFocusRefreshKey();
  const writePast = useCallback(
    (item: PromptDetail) =>
      navigation.navigate('JournalEntry', {
        promptQuestion: item.question,
        prefillTitle: item.default_title ?? undefined,
      }),
    [navigation],
  );
  const { week, stage } = useStagePromptPlace();
  const stagePrompts = useStagePrompts(stage, week);
  const openPrompt = useOpenStagePrompt(navigation, week);
  const tally = usePresenceTally();
  const waiting = tally.count + visibleStagePromptCount(stagePrompts);
  const settled = useSettled(EMPTY_SETTLE_MS, refreshKey);

  return (
    <>
      <ScreenScaffold scroll testID="journal-notification-center">
        <NotificationPresenceProvider value={tally.report}>
          <CurrentSections
            navigation={navigation}
            tally={tally}
            stagePrompts={stagePrompts}
            openPrompt={openPrompt}
            refreshKey={refreshKey}
          />
        </NotificationPresenceProvider>
        {settled && waiting === 0 ? (
          <Text style={styles.empty} testID="journal-notification-center-empty">
            {NOTIFICATION_CENTER_EMPTY}
          </Text>
        ) : null}
        <View testID="journal-notification-section-past-prompts">
          <SectionHeading shown title="Past prompts" />
          <PromptHistoryList refreshKey={refreshKey} onWrite={writePast} />
        </View>
      </ScreenScaffold>
      <ScreenDrawer visible={drawer.isOpen} onClose={drawer.close} screenName="Prompts">
        <DrawerNavSection currentScreen="Prompts" onNavigate={drawer.close} />
      </ScreenDrawer>
    </>
  );
}

const styles = StyleSheet.create({
  sectionHeading: {
    // The EditorialSection voice: a serif heading in ink, a section gap above.
    ...editorialType.heading,
    color: ink.primary,
    marginTop: rhythm.sectionGap,
    marginBottom: rhythm.blockGap,
  },
  empty: {
    ...editorialType.note,
    color: ink.soft,
    marginTop: rhythm.sectionGap,
  },
});

export default NotificationCenterScreen;
