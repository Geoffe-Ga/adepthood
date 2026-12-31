import { useNavigation } from '@react-navigation/native';
import type {
  NativeStackNavigationProp,
  NativeStackScreenProps,
} from '@react-navigation/native-stack';
import {
  BookOpen,
  CalendarDays,
  Download,
  FileText,
  FolderSync,
  FolderUp,
  Globe,
  KeyRound,
  LifeBuoy,
  LogOut,
  MessageSquare,
  ShieldCheck,
  Trash2,
  Vault,
} from 'lucide-react-native';
import React, { useCallback, useEffect, useRef } from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { BYOK_HUB_DISCLOSURE } from './byokDisclosure';
import { KEY_REJECTED_HUB_DESCRIPTION } from './byokOnlyCopy';
import {
  CORPUS_CONSENT_ROW_DESCRIPTION,
  CORPUS_CONSENT_ROW_LABEL,
  CORPUS_GROUP_TITLE,
  CORPUS_SORTING_HUB_LEAD,
} from './corpusConsentCopy';
import { CorpusConsentRows } from './CorpusConsentRows';
import { CORPUS_SWEEP_ROW_LABEL, corpusSweepRowDescription } from './corpusSweepCopy';
import { LEGAL_DOCUMENTS } from './legalLinks';
import { SettingsRow } from './shared/SettingsRow';
import SignOutEverywhereRow from './SignOutEverywhereRow';
import { useCorpusConsent } from './useCorpusConsent';
import { CORPUS_SWEEP_SOURCE, refreshSweepEstimate, useCorpusSweepPending } from './useCorpusSweep';
import { useVaultConnectionState } from './useVaultConnectionState';
import { vaultComesFirst, type VaultConnectionState } from './vaultConnectionState';

import { EditorialSection } from '@/components/layout/EditorialSection';
import { ScreenHeader } from '@/components/layout/ScreenHeader';
import { ScreenScaffold } from '@/components/layout/ScreenScaffold';
import { useAuth } from '@/context/AuthContext';
import { accent, ink, rhythm, type as typeRamp } from '@/design/tokens';
import { AdminInboxSettingsSection } from '@/features/AdminFeedback/AdminInboxSettingsSection';
import { FEEDBACK_CONTROL_TOKENS } from '@/features/Feedback/feedbackControlTokens';
import {
  SEND_FEEDBACK_LABEL,
  SETTINGS_FEEDBACK_DESCRIPTION,
} from '@/features/Feedback/feedbackCopy';
import { FEEDBACK_TEST_IDS } from '@/features/Feedback/feedbackTestIds';
import { openFeedbackComposer } from '@/features/Feedback/navigation';
import {
  SEED_ROW_DESCRIPTION,
  SEED_ROW_LABEL,
  SEED_ROW_VAULT_FIRST_DESCRIPTION,
} from '@/features/Seed/seedCopy';
import ChooseDepthsSection from '@/features/Settings/ChooseDepthsSection';
import JournalSection from '@/features/Settings/JournalSection';
import RestartProgramRow from '@/features/Settings/RestartProgramRow';
import SanghaSection from '@/features/Settings/SanghaSection';
import { VAULT_ROW_DESCRIPTION, VAULT_ROW_LABEL } from '@/features/Settings/vaultCopy';
import WorkshopLinkRow from '@/features/Settings/WorkshopLinkRow';
import { useScrollIntoViewOnce } from '@/hooks/useScrollIntoViewOnce';
import type { RootStackParamList } from '@/navigation/RootStack';
import { openExternalUrl } from '@/utils/openExternalUrl';

/**
 * Warm Settings landing hub (#835). Groups the scattered settings entries —
 * Account (API key, time zone) and Session (log out) — as warm editorial rows
 * on the shared scaffold. The header-right gear points here (not at a single
 * sub-screen); logout moved off the tab header and lives in the Session group.
 *
 * The groups run in the order a person meets them: the depths they chose
 * (and the Sangha door those open) first, then their account, their journal,
 * their corpus, the privacy promise, the copy they can take away, the ways to
 * reach us, the legal documents, and last the two ways out. Session sits at
 * the bottom on purpose: everything above it is how to keep and shape what
 * is here, and the only honest order is that before how to leave.
 */

const ICON_SIZE = 22;

/** Entry-visibility promise: the three privacy tiers are the user's choice. */
const PRIVACY_VISIBILITY_LINE =
  'You choose the privacy of every entry — Public, Personal, or Intimate.';
/** The hard guarantee that Intimate entries are never shared with any model. */
const PRIVACY_INTIMATE_LINE = 'Entries you mark Intimate are never sent to any AI.';
/** Full-sentence a11y label so screen-reader users hear both promises at once. */
const PRIVACY_A11Y_LABEL = `${PRIVACY_VISIBILITY_LINE} ${PRIVACY_INTIMATE_LINE}`;

interface AccountSectionProps {
  onApiKey: () => void;
  onTimezone: () => void;
  onProgramStart: () => void;
  /** The writer's provider refused their key on the last vault sort (#3595). */
  keyRejected: boolean;
}

/** Account group: the bring-your-own-key, time-zone and program-start destinations, the Workshop link (#4058), and Restart (#3954). */
const AccountSection = ({
  onApiKey,
  onTimezone,
  onProgramStart,
  keyRejected,
}: AccountSectionProps): React.JSX.Element => (
  <EditorialSection title="Account" testID="settings-group-account">
    <SettingsRow
      icon={KeyRound}
      label="API key"
      description={keyRejected ? KEY_REJECTED_HUB_DESCRIPTION : BYOK_HUB_DISCLOSURE}
      onPress={onApiKey}
      testID="settings-row-api-key"
    />
    <SettingsRow
      icon={Globe}
      label="Time zone"
      description="Set the zone streaks and daily stats count days in."
      onPress={onTimezone}
      testID="settings-row-timezone"
    />
    <SettingsRow
      icon={CalendarDays}
      label="Program start date"
      description="The day your 36 weeks count from. Change it any time in your first cycle."
      onPress={onProgramStart}
      testID="settings-row-program-start"
    />
    <WorkshopLinkRow />
    <RestartProgramRow />
  </EditorialSection>
);

/**
 * Privacy group: an informational statement surfacing the entry-visibility
 * tiers and the Intimate/AI guarantee as a first-class feature rather than a
 * buried setting. The statement stays non-interactive — it makes a promise, it
 * is not a destination. The vault row that used to sit here moved to Your
 * corpus (#3007), beside the other decisions about where your writing goes.
 */
const PrivacySection = (): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  return (
    <EditorialSection title="Privacy" testID="settings-group-privacy">
      <View
        style={styles.privacyStatement}
        accessibilityRole="text"
        accessibilityLabel={PRIVACY_A11Y_LABEL}
        testID="settings-privacy-statement"
      >
        <ShieldCheck color={accent.primary} size={ICON_SIZE} />
        <View style={styles.privacyText}>
          <Text style={[t.body, styles.privacyLine]}>{PRIVACY_VISIBILITY_LINE}</Text>
          <Text style={[t.caption, styles.privacyLineSoft]}>{PRIVACY_INTIMATE_LINE}</Text>
        </View>
      </View>
    </EditorialSection>
  );
};

/**
 * "Sort the rest of your writing" (#3499): the way to finish sorting writing
 * that predates the decision to sort it, one bounded pass at a time.
 *
 * Shown only when it can do something. Without a standing yes for what is
 * written here a pass sorts nothing, and with nothing unsorted there is
 * nothing to sort -- so the row is absent in both cases, and while the count
 * is unknown. It is an offer like the rest of this group: it says how much is
 * waiting and nothing about what is missed.
 */
const CorpusSweepRow = ({ onOpen }: { onOpen: () => void }): React.JSX.Element | null => {
  const { decisions } = useCorpusConsent();
  const granted =
    decisions?.some((decision) => decision.source === CORPUS_SWEEP_SOURCE && decision.granted) ??
    false;
  const pending = useCorpusSweepPending();
  useEffect(() => {
    if (granted) void refreshSweepEstimate();
  }, [granted]);
  if (!granted || pending === null || pending === 0) return null;
  return (
    <SettingsRow
      icon={FolderSync}
      label={CORPUS_SWEEP_ROW_LABEL}
      description={corpusSweepRowDescription(pending)}
      onPress={onOpen}
      testID="settings-row-corpus-sweep"
    />
  );
};

interface CorpusSectionProps {
  onSeedCorpus: () => void;
  onCorpusSweep: () => void;
  onCorpusConsent: () => void;
  onVault: () => void;
  seedDescription: string;
}

/**
 * Corpus group: where a corpus lives, the way in for writing that already
 * exists elsewhere, the sorting switches themselves, and the full account of
 * what they do. A corpus lives in a vault (#3015), so the place comes first
 * and the way in second (#3017). The switches sit here on the hub, not only
 * behind a sub-screen, because this is where somebody who has just given
 * their corpus a vault goes looking for them — the vault screen points here —
 * and a decision that is nowhere to be seen reads as one already made. Phrased
 * as an offer, not a task: the journal works fine on its own, every row only
 * widens what reflections can reach or where a copy goes, for people who want
 * that, and each switch is off until somebody turns it on, so it is a question
 * rather than a setting to correct.
 */
const CorpusSection = ({
  onSeedCorpus,
  onCorpusSweep,
  onCorpusConsent,
  onVault,
  seedDescription,
}: CorpusSectionProps): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  return (
    <EditorialSection title={CORPUS_GROUP_TITLE} testID="settings-group-corpus">
      <SettingsRow
        icon={Vault}
        label={VAULT_ROW_LABEL}
        description={VAULT_ROW_DESCRIPTION}
        onPress={onVault}
        testID="settings-row-vault"
      />
      <SettingsRow
        icon={FolderUp}
        label={SEED_ROW_LABEL}
        description={seedDescription}
        onPress={onSeedCorpus}
        testID="settings-row-seed-corpus"
      />
      <CorpusSweepRow onOpen={onCorpusSweep} />
      <Text style={[t.caption, styles.sortingLead]} testID="settings-corpus-sorting-lead">
        {CORPUS_SORTING_HUB_LEAD}
      </Text>
      <CorpusConsentRows offeredOnly />
      <SettingsRow
        icon={BookOpen}
        label={CORPUS_CONSENT_ROW_LABEL}
        description={CORPUS_CONSENT_ROW_DESCRIPTION}
        onPress={onCorpusConsent}
        testID="settings-row-corpus-consent"
      />
    </EditorialSection>
  );
};

/**
 * Where "Bring in your writing" leads, and what its row says (#3017).
 *
 * An account the server says has nothing attached is shown where its corpus
 * would live; every other account -- including one whose read is still out or
 * failed -- gets the picker. The read never holds the hub's render.
 */
function useSeedCorpusRow(
  navigation: NativeStackNavigationProp<RootStackParamList>,
  state: VaultConnectionState,
): {
  onSeedCorpus: () => void;
  seedDescription: string;
} {
  const vaultFirst = vaultComesFirst(state);
  const onSeedCorpus = useCallback(
    () => navigation.navigate(vaultFirst ? 'VaultSettings' : 'SeedCorpus'),
    [navigation, vaultFirst],
  );
  return {
    onSeedCorpus,
    seedDescription: vaultFirst ? SEED_ROW_VAULT_FIRST_DESCRIPTION : SEED_ROW_DESCRIPTION,
  };
}

/**
 * Your data group: the copy you can take away. It sits above Session on
 * purpose -- deletion is down there, at the very end, and the only honest
 * order is "here is how to keep your writing" before "here is how to destroy
 * it".
 */
const YourDataSection = ({ onExportData }: { onExportData: () => void }): React.JSX.Element => (
  <EditorialSection title="Your data" testID="settings-group-your-data">
    <SettingsRow
      icon={Download}
      label="Export my data"
      description="Download everything you have written, as JSON and as a readable journal."
      onPress={onExportData}
      testID="settings-row-export-data"
    />
  </EditorialSection>
);

interface SessionSectionProps {
  onLogout: () => void;
  onDeleteAccount: () => void;
}

/**
 * Session group: logging out here, signing out everywhere, and below them the
 * permanent one. Account deletion lives here rather than behind a support email because
 * App Store Guideline 5.1.1(v) requires the path to be inside the app — and
 * because a journal you cannot leave is not one you fully own.
 */
const SessionSection = ({ onLogout, onDeleteAccount }: SessionSectionProps): React.JSX.Element => (
  <EditorialSection title="Session" testID="settings-group-session">
    <SettingsRow
      icon={LogOut}
      label="Log out"
      description="Sign out of Adepthood on this device."
      onPress={onLogout}
      testID="settings-row-logout"
      destructive
    />
    <SignOutEverywhereRow />
    <SettingsRow
      icon={Trash2}
      label="Delete account"
      description="Erase your account from Adepthood. This cannot be undone."
      onPress={onDeleteAccount}
      testID="settings-row-delete-account"
      destructive
    />
  </EditorialSection>
);

/**
 * Legal group: the privacy policy and the terms, opened in the platform
 * browser. They are read outside the app on purpose — they are hosted
 * independently of this project's API, so they stay readable when it is not.
 */
const LegalSection = (): React.JSX.Element => (
  <EditorialSection title="Legal" testID="settings-group-legal">
    {LEGAL_DOCUMENTS.map((document) => (
      <SettingsRow
        key={document.id}
        icon={FileText}
        label={document.label}
        description={document.description}
        onPress={() => void openExternalUrl(document.url)}
        testID={document.testID}
      />
    ))}
  </EditorialSection>
);

/** Always-available Support & care destination (issue #892). */
const SupportSection = ({ onSupportCare }: { onSupportCare: () => void }): React.JSX.Element => (
  <EditorialSection title="Support & care" testID="settings-group-support">
    <SettingsRow
      icon={LifeBuoy}
      label="Support & care"
      description="Reach a person — crisis lines and professional care, any time."
      onPress={onSupportCare}
      testID="settings-row-support"
    />
  </EditorialSection>
);

/**
 * Private beta feedback (#2898): the same composer the header control opens,
 * reachable from the hub for anyone who looks for it here first. Its own small
 * group so the admin inbox entry (#2900) can sit beside it.
 */
const FeedbackSection = (): React.JSX.Element => {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  // Remembered as the composer's origin, so closing it returns focus here.
  const rowRef = useRef<View>(null);
  const onPress = useCallback(
    () => openFeedbackComposer(navigation, FEEDBACK_CONTROL_TOKENS.settingsRow, rowRef),
    [navigation],
  );
  return (
    <EditorialSection title="Beta feedback" testID="settings-group-feedback">
      <SettingsRow
        icon={MessageSquare}
        label={SEND_FEEDBACK_LABEL}
        description={SETTINGS_FEEDBACK_DESCRIPTION}
        onPress={onPress}
        testID={FEEDBACK_TEST_IDS.settingsRow}
        ref={rowRef}
      />
    </EditorialSection>
  );
};

/**
 * The navigator hands the hub its ``route``; a ``focus`` param opens it on one
 * part (#3006). Read from the prop rather than ``useRoute`` so a hub rendered
 * without a navigator (as its own tests do) still has nothing to look up.
 */
type SettingsHubScreenProps = Partial<NativeStackScreenProps<RootStackParamList, 'Settings'>>;

/** The hub's row handlers, each a stable callback onto one settings screen. */
function useHubNavigation(navigation: NativeStackNavigationProp<RootStackParamList>) {
  return {
    openApiKey: useCallback(() => navigation.navigate('ApiKeySettings'), [navigation]),
    openTimezone: useCallback(() => navigation.navigate('TimezoneSettings'), [navigation]),
    openProgramStart: useCallback(() => navigation.navigate('ProgramStartSettings'), [navigation]),
    openSupportCare: useCallback(() => navigation.navigate('SupportCare'), [navigation]),
    openExportData: useCallback(() => navigation.navigate('ExportData'), [navigation]),
    openCorpusConsent: useCallback(() => navigation.navigate('CorpusConsent'), [navigation]),
    openCorpusSweep: useCallback(() => navigation.navigate('CorpusSweep'), [navigation]),
    openDeleteAccount: useCallback(() => navigation.navigate('DeleteAccount'), [navigation]),
    openVault: useCallback(() => navigation.navigate('VaultSettings'), [navigation]),
  };
}

const SettingsHubScreen = ({ route }: SettingsHubScreenProps = {}): React.JSX.Element => {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const { logout } = useAuth();
  const focus = route?.params?.focus;
  const journalInView = useScrollIntoViewOnce(focus === 'writing-habit');
  const nav = useHubNavigation(navigation);
  const vaultRead = useVaultConnectionState();
  const seedRow = useSeedCorpusRow(navigation, vaultRead.state);
  const onLogout = useCallback(() => void logout(), [logout]);

  return (
    <ScreenScaffold scroll scrollRef={journalInView.scrollRef} testID="settings-hub-screen">
      <ScreenHeader
        eyebrow="Your account"
        title="Settings"
        titleHidden
        lead="Manage how Adepthood works for you."
      />
      <ChooseDepthsSection />
      <SanghaSection />
      <AccountSection
        onApiKey={nav.openApiKey}
        onTimezone={nav.openTimezone}
        onProgramStart={nav.openProgramStart}
        keyRejected={vaultRead.keyRejected}
      />
      <View testID="settings-journal-anchor" onLayout={journalInView.onTargetLayout}>
        <JournalSection focus={focus} />
      </View>
      <CorpusSection
        onSeedCorpus={seedRow.onSeedCorpus}
        seedDescription={seedRow.seedDescription}
        onCorpusSweep={nav.openCorpusSweep}
        onCorpusConsent={nav.openCorpusConsent}
        onVault={nav.openVault}
      />
      <PrivacySection />
      <YourDataSection onExportData={nav.openExportData} />
      <FeedbackSection />
      <AdminInboxSettingsSection />
      <SupportSection onSupportCare={nav.openSupportCare} />
      <LegalSection />
      <SessionSection onLogout={onLogout} onDeleteAccount={nav.openDeleteAccount} />
    </ScreenScaffold>
  );
};

const styles = StyleSheet.create({
  privacyStatement: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    paddingVertical: rhythm.blockGap,
  },
  privacyText: {
    flex: 1,
    marginLeft: rhythm.blockGap,
  },
  privacyLine: {
    color: ink.primary,
  },
  privacyLineSoft: {
    color: ink.soft,
    marginTop: rhythm.blockGap / 3,
  },
  sortingLead: {
    color: ink.soft,
    marginTop: rhythm.blockGap,
  },
});

export default SettingsHubScreen;
