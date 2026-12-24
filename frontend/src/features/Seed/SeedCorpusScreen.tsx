/**
 * "Bring in what you've written" — the screen where a person hands documents
 * they already have to their corpus, so reflections read from everything they
 * have written rather than only what they have typed here.
 *
 * **A corpus lives in a vault (#3015).** A document goes to the account's vault
 * or nowhere, so this screen reads the account's vault once on mount (#3017).
 * When the server says nothing is attached, the picker is replaced by an
 * invitation to give the corpus a place first — never a dead end, and the
 * screen itself stays where it is. Every other answer, including a read still
 * out or one that failed, keeps the picker: unknown is never read as none, and
 * the server's own `vault_required` answer is the backstop. Where a sent
 * document lands is still the server's answer, and each row reports it.
 *
 * The invitation is declinable and unhurried: no counter to fill, no streak, no
 * praise for bringing in more. The tier chooser sits above the picker so the
 * choice is made *before* anything is sent, and every document that comes back
 * says plainly where it got to — including the vault that cannot take files
 * yet and the corpus that is waiting on a permission, neither of which is a
 * failure of theirs.
 *
 * **The run is the app's, not this screen's (#3772).** Documents go through the
 * app-level upload queue, so leaving carries on and coming back shows the same
 * rows; the pickers stay open while a batch is going over, and each new pick or
 * folder is queued behind it under its own header. Closing the tab or the app
 * does stop it, and the screen says so while anything is going over.
 *
 * **A phone browser (#3811).** There, switching apps pauses the upload and no
 * close prompt is ever shown, so the screen says beneath the picker that the
 * tab has to stay open until it finishes. When the browser discarded the page
 * mid-run, the next open says the last upload stopped partway and how many
 * landed, so the person knows to choose the rest again.
 */
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { SeedConflictAnswerAll } from './SeedConflictActions';
import {
  SEED_BACKGROUND_NOTE,
  SEED_CHOOSE_LABEL,
  SEED_CONSENT_LINK_LABEL,
  SEED_CONSENT_PROMPT,
  SEED_EMPTY_INVITATION,
  SEED_KEEP_TAB_OPEN_LINE,
  SEED_STOP_ALL_LABEL,
  SEED_VAULT_INVITATION,
  SEED_VAULT_INVITATION_LINK_LABEL,
  seedProgressLine,
  seedRetryLabel,
  seedStoppedRunLine,
  seedSummaryLine,
  seedUnconfirmedLine,
} from './seedCopy';
import { SeedFileReview, SeedPerFileSwitch } from './SeedFileReview';
import { SEED_CHOOSE_FOLDER_LABEL } from './seedFolderCopy';
import { SeedFolderReview } from './SeedFolderReview';
import { SEED_JSON_EXPORT_NOTE } from './seedJsonExport';
import { SeedRunList } from './SeedRunList';
import { useFollowStagedSeed } from './seedStagedFollow';
import { SeedVaultReceiptsLink } from './SeedVaultReceipts';
import { isTouchFirstWeb } from './touchFirstWeb';
import { takeStoppedUploadRun } from './uploadRunMarker';
import { useKeyConsent } from './useKeyConsent';
import { useSeedFolder, type SeedFolderController } from './useSeedFolder';
import { useSeedRun, type SeedRunController } from './useSeedRun';

import type { JournalClassification } from '@/api';
import { BottomFade } from '@/components/layout/BottomFade';
import { EditorialSection } from '@/components/layout/EditorialSection';
import { ScreenHeader } from '@/components/layout/ScreenHeader';
import { ScreenScaffold } from '@/components/layout/ScreenScaffold';
import { accent, BORDER_RADIUS, ink, rhythm, SPACING, surface, touchTarget } from '@/design/tokens';
import PrivacyTierControl from '@/features/Journal/PrivacyTierControl';
import { useVaultConnectionState } from '@/features/Settings/useVaultConnectionState';
import { vaultComesFirst } from '@/features/Settings/vaultConnectionState';
import type { RootStackParamList } from '@/navigation/RootStack';
import { useUploadQueueStore } from '@/store/useUploadQueueStore';

/** Sits above the tier control, so the choice reads as a choice. */
const TIER_PROMPT =
  'Everything you choose now is kept at the privacy level you pick here, unless you give a file its own.';

/**
 * A run this tab marked as going that never finished in its page: the browser
 * discarded it (#3811). Read once, on the first open with the queue idle; a
 * queue still sending is this page's own run, and its mark is left alone.
 *
 * Taking the mark deletes it, so it is taken after mount, never during render
 * (#4023): React may render and throw away a first pass -- a sibling that
 * suspends, or Strict Mode rendering twice -- and a read spent there leaves the
 * committed screen nothing to say. The ref keeps Strict Mode's second effect
 * pass from reading again.
 */
function useStoppedUploadRun(): number | null {
  const [landed, setLanded] = useState<number | null>(null);
  const taken = useRef(false);
  useEffect(() => {
    if (taken.current) return;
    taken.current = true;
    if (useUploadQueueStore.getState().isSending) return;
    const stopped = takeStoppedUploadRun();
    if (stopped !== null) setLanded(stopped.landed);
  }, []);
  return landed;
}

/** What became of the upload a discarded page stopped; nothing when there was none. */
const SeedStoppedRunNotice = (): React.JSX.Element | null => {
  const landed = useStoppedUploadRun();
  if (landed === null) return null;
  return (
    <Text style={styles.notice} testID="seed-stopped-run">
      {seedStoppedRunLine(landed)}
    </Text>
  );
};

/** On a phone browser: the upload only runs while this tab is open and in front. */
const SeedKeepTabOpenNote = (): React.JSX.Element | null => {
  const [touchFirst] = useState(isTouchFirstWeb);
  if (!touchFirst) return null;
  return (
    <Text style={styles.notice} testID="seed-keep-tab-open">
      {SEED_KEEP_TAB_OPEN_LINE}
    </Text>
  );
};

/** A picker or action button; pickers stay open while a batch goes over (#3772). */
const ChooseButton = ({
  onPress,
  disabled,
  label = SEED_CHOOSE_LABEL,
  testID = 'seed-choose-button',
}: {
  onPress: () => void;
  disabled: boolean;
  label?: string;
  testID?: string;
}): React.JSX.Element => (
  <TouchableOpacity
    style={[styles.chooseButton, disabled ? styles.chooseButtonDisabled : null]}
    onPress={onPress}
    disabled={disabled}
    accessibilityRole="button"
    accessibilityLabel={label}
    accessibilityState={{ disabled }}
    testID={testID}
  >
    <Text style={styles.chooseButtonText}>{label}</Text>
  </TouchableOpacity>
);

/**
 * The folder half of the picker: a "choose a folder" button where the browser
 * can choose one, its notice, and the review a chosen folder waits in. Nothing
 * at all on a platform with no folder picker, which keeps the file picker.
 */
const SeedFolderSection = ({
  folder,
  classification,
}: {
  folder: SeedFolderController;
  classification: JournalClassification;
}): React.JSX.Element | null => {
  if (!folder.supported) return null;
  return (
    <>
      <ChooseButton
        onPress={() => void folder.chooseFolder()}
        disabled={folder.review !== null}
        label={SEED_CHOOSE_FOLDER_LABEL}
        testID="seed-choose-folder-button"
      />
      {folder.notice ? (
        <Text style={styles.notice} testID="seed-folder-notice">
          {folder.notice}
        </Text>
      ) : null}
      {folder.review ? (
        <SeedFolderReview folder={folder} review={folder.review} classification={classification} />
      ) : null}
    </>
  );
};

/**
 * How far along the run is, while it is going over.
 *
 * A moving indicator alongside the position, because the per-row text and a
 * disabled button are both static: a run whose documents each take a round
 * trip can sit for a long time looking hung. The position counts the whole
 * run, which is exactly the list rendered below it.
 */
const SeedProgress = ({ line }: { line: string | null }): React.JSX.Element | null => {
  if (line === null) {
    return null;
  }
  return (
    <View
      style={styles.progress}
      testID="seed-progress"
      accessibilityRole="progressbar"
      accessibilityLabel={line}
      accessibilityLiveRegion="polite"
    >
      <ActivityIndicator color={accent.primary} />
      <Text style={styles.progressText} testID="seed-progress-line">
        {line}
      </Text>
    </View>
  );
};

/**
 * While anything is going over: that it carries on around the app, that closing
 * the tab or the app stops it, and the way to stop it here.
 */
const SeedQueueControls = ({ run }: { run: SeedRunController }): React.JSX.Element | null => {
  if (!run.isSending) return null;
  return (
    <View testID="seed-background-note">
      <Text style={styles.notice}>{SEED_BACKGROUND_NOTE}</Text>
      <TouchableOpacity
        onPress={run.cancel}
        accessibilityRole="button"
        accessibilityLabel={SEED_STOP_ALL_LABEL}
        testID="seed-stop-all"
      >
        <Text style={styles.stop}>{SEED_STOP_ALL_LABEL}</Text>
      </TouchableOpacity>
    </View>
  );
};

interface SeedInvitationProps {
  prompt: string;
  linkLabel: string;
  onPress: () => void;
  testID: string;
  linkTestID: string;
}

/**
 * A sentence and the way somewhere else, asking for nothing here.
 *
 * Two uses. The consent one is shown only once the server has actually answered
 * `consent_required`, so it is a response to something that happened rather
 * than a pre-flight check this screen invented; agreeing to have documents
 * sorted is a decision made where its consequences are spelled out. The vault
 * one is shown in place of the picker when there is nowhere to keep a document
 * yet (#3017), and leads to where a corpus lives.
 */
const SeedInvitation = ({
  prompt,
  linkLabel,
  onPress,
  testID,
  linkTestID,
}: SeedInvitationProps): React.JSX.Element => (
  <View style={styles.consent} testID={testID}>
    <Text style={styles.consentPrompt}>{prompt}</Text>
    <TouchableOpacity
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={linkLabel}
      testID={linkTestID}
    >
      <Text style={styles.consentLink}>{linkLabel}</Text>
    </TouchableOpacity>
  </View>
);

/**
 * The offer to send again the documents that did not go over (#3556): only
 * once the run is idle, only while there is something a retry may send, and
 * counting exactly that. Anything that landed is never part of it.
 */
const RetryButton = ({ run }: { run: SeedRunController }): React.JSX.Element | null => {
  if (run.isSending || run.retryableCount === 0) return null;
  return (
    <ChooseButton
      onPress={() => void run.retryFailed()}
      disabled={false}
      label={seedRetryLabel(run.retryableCount)}
      testID="seed-retry-button"
    />
  );
};

interface SeedCorpusBodyProps {
  run: SeedRunController;
  folder: SeedFolderController;
  onOpenConsent: () => void;
}

/** The screen's heading, the same whether or not there is a picker beneath it. */
const SeedHeader = (): React.JSX.Element => (
  <ScreenHeader
    eyebrow="Your writing"
    title="Bring in what you've written"
    lead={SEED_EMPTY_INVITATION}
  />
);

/** What the screen shows when there is nowhere to keep a document yet (#3017). */
const SeedVaultFirst = ({ onOpenVault }: { onOpenVault: () => void }): React.JSX.Element => (
  <>
    <SeedHeader />
    <SeedInvitation
      prompt={SEED_VAULT_INVITATION}
      linkLabel={SEED_VAULT_INVITATION_LINK_LABEL}
      onPress={onOpenVault}
      testID="seed-vault-invitation"
      linkTestID="seed-vault-invitation-link"
    />
  </>
);

/**
 * The whole queue's counts (#3771) -- landed, failed, remaining, skipped -- and,
 * beneath them, the failed that may have arrived after all.
 */
const SeedSummary = ({ run }: { run: SeedRunController }): React.JSX.Element | null => {
  const summary = seedSummaryLine(run.tally);
  if (summary === null) return null;
  const unconfirmed = seedUnconfirmedLine(run.tally);
  return (
    <>
      <Text style={styles.summary} testID="seed-summary">
        {summary}
      </Text>
      {unconfirmed ? (
        <Text style={styles.summaryDetail} testID="seed-summary-unconfirmed">
          {unconfirmed}
        </Text>
      ) : null}
    </>
  );
};

/** The way to the upload consent, once the server has asked for it. */
const SeedConsentInvitation = ({
  onOpenConsent,
}: {
  onOpenConsent: () => void;
}): React.JSX.Element => (
  <SeedInvitation
    prompt={SEED_CONSENT_PROMPT}
    linkLabel={SEED_CONSENT_LINK_LABEL}
    onPress={onOpenConsent}
    testID="seed-consent-invitation"
    linkTestID="seed-consent-link"
  />
);

/** The file picker, and the review its files wait in while each is given a level. */
const SeedFilesSection = ({ run }: { run: SeedRunController }): React.JSX.Element => {
  const { waiting } = run.fileReview;
  return (
    <>
      <ChooseButton onPress={() => void run.choose()} disabled={waiting !== null} />
      {waiting ? (
        <SeedFileReview
          review={run.fileReview}
          waiting={waiting}
          classification={run.classification}
        />
      ) : null}
    </>
  );
};

/** Everything above the run: the picker, the privacy choice, and how the run stands. */
const SeedCorpusTopMatter = ({
  run,
  folder,
  onOpenConsent,
}: SeedCorpusBodyProps): React.JSX.Element => {
  return (
    <>
      <SeedHeader />
      <EditorialSection title="Privacy" testID="seed-privacy">
        <Text style={styles.tierPrompt}>{TIER_PROMPT}</Text>
        <PrivacyTierControl value={run.classification} onChange={run.chooseClassification} />
        <SeedPerFileSwitch review={run.fileReview} />
      </EditorialSection>
      <Text style={styles.notice} testID="seed-json-export-note">
        {SEED_JSON_EXPORT_NOTE}
      </Text>
      <SeedStoppedRunNotice />
      <SeedFilesSection run={run} />
      <SeedKeepTabOpenNote />
      <SeedFolderSection folder={folder} classification={run.classification} />
      <SeedProgress
        line={seedProgressLine(
          run.tally,
          run.isPaused,
          run.isWaitingOnVault,
          run.isCatchingUp,
          run.waitingOn,
        )}
      />
      <SeedQueueControls run={run} />
      {run.notice ? (
        <Text style={styles.notice} testID="seed-notice">
          {run.notice}
        </Text>
      ) : null}
      <SeedSummary run={run} />
      <SeedConflictAnswerAll />
      {run.needsConsent ? <SeedConsentInvitation onOpenConsent={onOpenConsent} /> : null}
      <RetryButton run={run} />
      <SeedVaultReceiptsLink
        landed={run.landedInVault}
        landedNames={run.landedInVaultNames}
        isSending={run.isSending}
      />
    </>
  );
};

/**
 * The screen body, given a run to read and drive: one virtualised list whose
 * header is everything above the run (#3882), so the page scrolls as one
 * surface and only the rows near the viewport are mounted.
 */
const SeedCorpusBody = ({ run, folder, onOpenConsent }: SeedCorpusBodyProps): React.JSX.Element => (
  <>
    <SeedRunList
      batches={run.batches}
      onStop={run.cancelBatch}
      header={<SeedCorpusTopMatter run={run} folder={folder} onOpenConsent={onOpenConsent} />}
    />
    <BottomFade />
  </>
);

/** The corpus-seeding screen. */
function SeedCorpusScreen(): React.JSX.Element {
  // Asked once before a new upload run starts, when a saved key could pay (#3815).
  const keyConsent = useKeyConsent('upload');
  const { state: vault } = useVaultConnectionState();
  // A managed vault takes far smaller documents, so the run refuses one past
  // its limit before reading it (#3872).
  const run = useSeedRun({ askKeyConsent: keyConsent.ask, managedVault: vault.kind === 'managed' });
  const folder = useSeedFolder(run.sendDocuments);
  // A staged row takes the outcome its vault job came to, once known (#4073).
  useFollowStagedSeed();
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const openConsent = useCallback(() => navigation.navigate('CorpusConsent'), [navigation]);
  const openVault = useCallback(() => navigation.navigate('VaultSettings'), [navigation]);
  if (vaultComesFirst(vault)) {
    return (
      <ScreenScaffold scroll testID="seed-corpus-screen">
        <SeedVaultFirst onOpenVault={openVault} />
        {keyConsent.dialog}
      </ScreenScaffold>
    );
  }
  return (
    <ScreenScaffold testID="seed-corpus-screen">
      <SeedCorpusBody run={run} folder={folder} onOpenConsent={openConsent} />
      {keyConsent.dialog}
    </ScreenScaffold>
  );
}

const styles = StyleSheet.create({
  tierPrompt: {
    color: ink.soft,
    marginBottom: SPACING.sm,
  },
  chooseButton: {
    alignItems: 'center',
    backgroundColor: accent.primary,
    borderRadius: BORDER_RADIUS.md,
    justifyContent: 'center',
    marginTop: rhythm.sectionGap,
    minHeight: touchTarget.minimum,
    paddingHorizontal: SPACING.lg,
  },
  chooseButtonDisabled: {
    backgroundColor: accent.strong,
  },
  chooseButtonText: {
    color: accent.onPrimary,
    fontWeight: '600',
  },
  progress: {
    alignItems: 'center',
    flexDirection: 'row',
    gap: SPACING.sm,
    marginTop: SPACING.md,
  },
  progressText: {
    color: ink.soft,
  },
  stop: {
    color: accent.primary,
    fontWeight: '600',
    minHeight: touchTarget.minimum,
    paddingTop: SPACING.md,
  },
  notice: {
    color: ink.soft,
    marginTop: SPACING.md,
  },
  summary: {
    color: ink.primary,
    marginTop: SPACING.md,
  },
  summaryDetail: {
    color: ink.soft,
    marginTop: SPACING.xs,
  },
  consent: {
    backgroundColor: surface.sunken,
    borderRadius: BORDER_RADIUS.md,
    marginTop: rhythm.blockGap,
    padding: SPACING.md,
  },
  consentPrompt: {
    color: ink.primary,
    lineHeight: 20,
  },
  consentLink: {
    color: accent.primary,
    fontWeight: '600',
    marginTop: SPACING.sm,
    minHeight: touchTarget.minimum,
    paddingTop: SPACING.md,
  },
});

export default SeedCorpusScreen;
