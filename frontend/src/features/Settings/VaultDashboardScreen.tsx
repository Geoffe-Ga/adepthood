/**
 * "Your vault" (#3776): did my files land, what has Creek done with them, and
 * which parts of my vault hold something -- and which are still quiet, and why.
 *
 * Opened deliberately, from Settings → Where your writing lives or from a
 * finished Seed run, and never pushed anywhere else (NORTH-STAR "Default to
 * quiet"). It renders ``GET /vault/pipeline`` (#3775) section by section. First
 * the passes adepthood ran, as a table with one row per stage and a button on
 * each row short of done (:mod:`./VaultPipelineTable`). Then the whole corpus
 * (#3796): how many of the files sent landed, and each stage as "x of y files"
 * over every file held. Then the receipts of what came in, the stages Creek
 * stamped on each recent file, and one row per ontology folder with its count.
 * Counts are counts and a finished stage is a tick: no score, no streak, no
 * percent-complete bar.
 *
 * Read once each time the screen comes into focus, and re-read every
 * :data:`VAULT_DASHBOARD_POLL_INTERVAL_MS` only while a pass or a vault job is
 * still going and the screen is in front. Owner-only, and read-only but for
 * two offers: a stage row's own "Retry" or "Complete" runs that one stage, and
 * wherever something did not finish, "Try to fix now"
 * (:mod:`./VaultDashboardFixNow`) asks for another pass over everything, or --
 * for files that couldn't be confirmed -- takes the person to Seed to send them
 * again.
 */
import { useFocusEffect, useIsFocused } from '@react-navigation/native';
import { Check, ChevronDown, ChevronRight } from 'lucide-react-native';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';

import { CORPUS_GROUP_TITLE } from './corpusConsentCopy';
import { ManagedVaultReachability } from './ManagedVaultReachability';
import {
  loadOlderVaultReceipts,
  refreshVaultPipeline,
  useOlderVaultReceipts,
  useVaultPipeline,
} from './useVaultPipeline';
import { refreshVaultPraxis } from './useVaultPraxis';
import {
  batchCountsLine,
  batchHeading,
  documentStageLabel,
  documentStageMark,
  areaAccessibilityLabel,
  areaNote,
  areaSummary,
  childLabel,
  childNote,
  CORPUS_TOTALS_HEADING,
  CORPUS_TOTALS_NONE_WORKED,
  CORPUS_TOTALS_NOTHING_SENT,
  filesOfLine,
  folderLabel,
  indexedLine,
  landedInLine,
  receiptLine,
  passagesOfCeilingLine,
  sentLandedLine,
  sentNotLandedLine,
  stageLeftLine,
  VAULT_CREEK_HEADING,
  VAULT_DASHBOARD_LEAD,
  VAULT_DASHBOARD_NOT_CONNECTED,
  VAULT_DASHBOARD_NOTHING_YET,
  VAULT_DASHBOARD_OPEN_SETTINGS,
  VAULT_DASHBOARD_READ_FAILURE,
  VAULT_DASHBOARD_READING_AGAIN,
  VAULT_DASHBOARD_RETRY,
  VAULT_DASHBOARD_TITLE,
  VAULT_DASHBOARD_TRY_AGAIN_HINT,
  VAULT_DASHBOARD_UNREACHABLE,
  VAULT_DASHBOARD_WAKING,
  VAULT_DOCUMENTS_HEADING,
  VAULT_SHAPE_HEADING,
  VAULT_UPDATE_NEEDED,
  VAULT_UPLOADS_EARLIER_FAILED,
  VAULT_UPLOADS_HEADING,
  VAULT_UPLOADS_SHOW_EARLIER,
  withheldLine,
} from './vaultDashboardCopy';
import { FixPassesNow, ResendUnconfirmed } from './VaultDashboardFixNow';
import {
  corpusPassageCount,
  groupFolderAreas,
  groupReceipts,
  isPipelineBusy,
  sentSummary,
  stageFinished,
  type ReceiptGroup,
  type VaultArea,
} from './vaultDashboardModel';
import { PassTable } from './VaultPipelineTable';
import { VaultPraxisSection } from './VaultPraxisSection';

import type { VaultDocument, VaultFolder, VaultPipeline } from '@/api';
import { decorativeHidden } from '@/components/a11yHidden';
import { Button } from '@/components/Button';
import { NAV_ICON_SIZE } from '@/components/drawer/navIcon';
import { Glyph } from '@/components/Glyph';
import { EditorialSection } from '@/components/layout/EditorialSection';
import { ScreenHeader } from '@/components/layout/ScreenHeader';
import { ScreenScaffold } from '@/components/layout/ScreenScaffold';
import {
  accent,
  BORDER_RADIUS,
  ink,
  rhythm,
  SPACING,
  surface,
  touchTarget,
  type as typeRamp,
} from '@/design/tokens';
import type { RootStackParamList } from '@/navigation/RootStack';
import { detectDeviceTimezone } from '@/utils/dateUtils';

/**
 * How often a going pass is re-read: often enough to see it move, rare enough
 * to sit quietly beside the rest of the app. Six reads a minute is a tenth of
 * the server's ambient per-client floor (``FALLBACK_RATE_LIMIT``, 60 a minute).
 */
export const VAULT_DASHBOARD_POLL_INTERVAL_MS = 10_000;

interface DashboardNavigation {
  navigate?: <Screen extends keyof RootStackParamList>(
    ..._args: undefined extends RootStackParamList[Screen]
      ? [Screen] | [Screen, RootStackParamList[Screen]]
      : [Screen, RootStackParamList[Screen]]
  ) => void;
}

/** A ref that reads ``true`` while the component is mounted. */
function useMounted(): React.MutableRefObject<boolean> {
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return mounted;
}

/** Read on every focus; ``reading`` is true until the first read of this visit settles. */
function useFocusRead(): { reading: boolean; read: () => void } {
  const [reading, setReading] = useState(true);
  const mounted = useMounted();
  const read = useCallback(() => {
    setReading(true);
    void refreshVaultPraxis();
    void refreshVaultPipeline().then(() => {
      if (mounted.current) setReading(false);
    });
  }, [mounted]);
  useFocusEffect(read);
  return { reading, read };
}

/**
 * Re-read every :data:`VAULT_DASHBOARD_POLL_INTERVAL_MS` until cancelled: a
 * chain of timeouts, so a slow read is never overtaken by the next. Returns
 * the cancel.
 */
function pollUntilCancelled(): () => void {
  const state: { cancelled: boolean; timer?: ReturnType<typeof setTimeout> } = {
    cancelled: false,
  };
  function schedule(): void {
    state.timer = setTimeout(() => {
      void refreshVaultPipeline().then(() => {
        if (!state.cancelled) schedule();
      });
    }, VAULT_DASHBOARD_POLL_INTERVAL_MS);
  }
  schedule();
  return () => {
    state.cancelled = true;
    clearTimeout(state.timer);
  };
}

/**
 * Whether the answer on screen still needs watching: something is going, or
 * something was in the answer just before it. A pass finishes one stage and
 * queues the next in two steps, so one quiet answer can be the moment between
 * them. A second one is the end.
 */
function useStillWatching(answer: VaultPipeline | null): boolean {
  const going = isPipelineBusy(answer);
  const [seen, setSeen] = useState({ answer, going, justWentQuiet: false });
  if (seen.answer !== answer) {
    setSeen({ answer, going, justWentQuiet: seen.going && !going });
  }
  return going || seen.justWentQuiet;
}

/** Poll only while a pass needs watching and this screen is the one in front. */
function usePipelinePolling(answer: VaultPipeline | null): void {
  const watching = useStillWatching(answer);
  const busy = useIsFocused() && watching;
  useEffect(() => (busy ? pollUntilCancelled() : undefined), [busy]);
}

/**
 * How long apart a waking Corpus is read again, about a minute in all, before
 * the page falls back to "not reachable". A managed vault stopped while idle
 * takes roughly forty seconds to boot.
 */
export const VAULT_WAKING_RETRY_DELAYS_MS: readonly number[] = [5_000, 10_000, 15_000, 30_000];

function countOneMore(made: number): number {
  return made + 1;
}

/**
 * Read a waking Corpus again on its own, with a growing wait, and say whether
 * it is still doing so. Every attempt counts whether or not the read landed,
 * and a Corpus that stops waking starts the count over.
 */
function useWakingRetry(answer: VaultPipeline | null): boolean {
  const waking = answer?.vault_waking === true;
  const [attempts, setAttempts] = useState(0);
  useEffect(() => {
    if (!waking) setAttempts(0);
  }, [waking]);
  const readAgain = useCallback(() => {
    void refreshVaultPipeline().then(() => setAttempts(countOneMore));
  }, []);
  useEffect(() => {
    const delay = VAULT_WAKING_RETRY_DELAYS_MS[attempts];
    if (!waking || delay === undefined) return undefined;
    const timer = setTimeout(readAgain, delay);
    return () => clearTimeout(timer);
  }, [waking, attempts, readAgain]);
  return waking && attempts < VAULT_WAKING_RETRY_DELAYS_MS.length;
}

/**
 * The outage notice, built around its one action. It says what is the matter
 * and that the writing is kept, then what "Try again" does, then the button,
 * and under it the one status line a try that still found the Corpus out
 * leaves. Once a try finds it answering the page reads again and says so in
 * place of all of that, so "answered" never stands beside "not reachable".
 */
const UnreachableNotice = ({ answer }: { answer: VaultPipeline }): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const [answeredFor, setAnsweredFor] = useState<VaultPipeline | null>(null);
  const readAgain = useCallback(() => {
    setAnsweredFor(answer);
    void refreshVaultPipeline();
  }, [answer]);
  if (answeredFor === answer) {
    return (
      <View style={styles.notice} testID="vault-dashboard-unreachable">
        <Text
          style={[t.body, styles.noticeText]}
          testID="vault-dashboard-unreachable-line"
          accessibilityLiveRegion="polite"
        >
          {VAULT_DASHBOARD_READING_AGAIN}
        </Text>
      </View>
    );
  }
  return (
    <View style={styles.notice} testID="vault-dashboard-unreachable">
      <Text style={[t.body, styles.noticeText]} testID="vault-dashboard-unreachable-line">
        {VAULT_DASHBOARD_UNREACHABLE}
      </Text>
      <Text style={[t.label, styles.noticeHint]}>{VAULT_DASHBOARD_TRY_AGAIN_HINT}</Text>
      <ManagedVaultReachability alreadySaidOut onReachable={readAgain} />
    </View>
  );
};

/** The one sentence for a vault whose half of the answer is missing. */
const VaultReachNotice = ({
  answer,
  navigation,
  waking,
}: {
  answer: VaultPipeline;
  navigation?: DashboardNavigation;
  waking: boolean;
}): React.JSX.Element | null => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  if (answer.vault_unreachable && waking) {
    return (
      <View style={styles.notice} testID="vault-dashboard-waking" accessibilityLiveRegion="polite">
        <Text style={[t.body, styles.paragraph]}>{VAULT_DASHBOARD_WAKING}</Text>
      </View>
    );
  }
  if (answer.vault_unreachable) return <UnreachableNotice answer={answer} />;
  if (answer.vault_status === 'update_needed') {
    return (
      <View style={styles.notice} testID="vault-dashboard-update-needed">
        <Text style={[t.body, styles.noticeText]}>{VAULT_UPDATE_NEEDED}</Text>
      </View>
    );
  }
  if (answer.vault_status === 'not_connected') {
    return (
      <View style={styles.notice} testID="vault-dashboard-not-connected">
        <Text style={[t.body, styles.paragraph]}>{VAULT_DASHBOARD_NOT_CONNECTED}</Text>
        <Button
          label={VAULT_DASHBOARD_OPEN_SETTINGS}
          variant="secondary"
          onPress={() => navigation?.navigate?.('VaultSettings')}
          testID="vault-dashboard-open-settings"
          style={styles.noticeButton}
        />
      </View>
    );
  }
  return null;
};

type StageTotals = NonNullable<NonNullable<VaultPipeline['vault']>['stage_totals']>;

/** Every file the account sent: how many landed, and how many did not and why. */
const SentLines = ({ answer }: { answer: VaultPipeline }): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const sent = sentSummary(answer.totals.sent);
  const notLanded = sentNotLandedLine(sent);
  return (
    <View style={styles.card}>
      <Text
        style={[t.body, sent.total > 0 ? styles.name : styles.noticeText, styles.numerals]}
        testID="corpus-totals-sent"
      >
        {sent.total > 0 ? sentLandedLine(sent.landed, sent.total) : CORPUS_TOTALS_NOTHING_SENT}
      </Text>
      {notLanded ? (
        <Text style={[t.caption, styles.soft, styles.numerals]} testID="corpus-totals-not-landed">
          {notLanded}
        </Text>
      ) : null}
    </View>
  );
};

/**
 * One stage over the whole corpus: its name, "x of y files", and the finished
 * tick in a slot every row keeps, so the counts share one right edge whether a
 * row is ticked or not. What the stage left behind sits under it, on its row.
 */
const StageTotalRow = ({
  row,
  documents,
  index,
}: {
  row: StageTotals['stages'][number];
  documents: number;
  index: number;
}): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const at = String(index);
  const left = stageLeftLine(row.partial, row.failed);
  return (
    <View
      style={[styles.line, index === 0 ? styles.firstLine : null]}
      testID={`corpus-stage-${at}`}
    >
      <View style={styles.stageHead}>
        <Text style={[t.body, styles.name, styles.folderLabel]} testID={`corpus-stage-label-${at}`}>
          {documentStageLabel(row.stage)}
        </Text>
        <Text style={[t.body, styles.count, styles.numerals]} testID={`corpus-stage-count-${at}`}>
          {filesOfLine(row.covered, documents)}
        </Text>
        <View style={styles.tickRoom}>
          {stageFinished(row.covered, documents) ? (
            <Glyph
              icon={Check}
              textStyle={[t.body, styles.tick]}
              testID={`corpus-stage-done-${at}`}
            />
          ) : null}
        </View>
      </View>
      {left ? (
        <Text style={[t.caption, styles.soft, styles.numerals]} testID={`corpus-stage-left-${at}`}>
          {left}
        </Text>
      ) : null}
    </View>
  );
};

/** Each stage over every file held, or the one line that stands in for them. */
const StageTotalsCard = ({
  totals,
  landed,
}: {
  totals: StageTotals | null;
  landed: number;
}): React.JSX.Element | null => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  if (totals === null) {
    return (
      <View style={styles.notice} testID="corpus-totals-update-needed">
        <Text style={[t.body, styles.noticeText]}>{VAULT_UPDATE_NEEDED}</Text>
      </View>
    );
  }
  if (totals.documents === 0) {
    return landed > 0 ? (
      <Text style={[t.body, styles.paragraph]}>{CORPUS_TOTALS_NONE_WORKED}</Text>
    ) : null;
  }
  return (
    <View style={styles.card} testID="corpus-totals-stages">
      {totals.stages.map((row, index) => (
        <StageTotalRow key={row.stage} row={row} documents={totals.documents} index={index} />
      ))}
    </View>
  );
};

/** The whole Corpus in passages, beside the size a managed vault is built for (#3890). */
const PassagesLine = ({ folders }: { folders: readonly VaultFolder[] }): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  return (
    <Text style={[t.body, styles.paragraph, styles.numerals]} testID="corpus-totals-passages">
      {passagesOfCeilingLine(corpusPassageCount(folders))}
    </Text>
  );
};

/**
 * Everything sent in (#3796): the files that landed out of all that were sent,
 * then each stage as "x of y files" over the whole corpus. Without the vault's
 * half the sent line stands alone -- the notice above already says why.
 */
const CorpusTotalsSection = ({ answer }: { answer: VaultPipeline }): React.JSX.Element => (
  <EditorialSection title={CORPUS_TOTALS_HEADING} testID="corpus-totals">
    <SentLines answer={answer} />
    {answer.vault ? <PassagesLine folders={answer.vault.folders} /> : null}
    {answer.vault ? (
      <StageTotalsCard
        totals={answer.vault.stage_totals}
        landed={sentSummary(answer.totals.sent).landed}
      />
    ) : null}
  </EditorialSection>
);

/** One import: its heading and counts, then each file and where it went. */
const ReceiptGroupCard = ({ group }: { group: ReceiptGroup }): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  return (
    <View style={styles.card} testID={`vault-upload-group-${group.key}`}>
      <View style={styles.cardHead}>
        <Text style={[t.label, styles.cardTitle]}>{batchHeading(group.kind, group.day)}</Text>
        <Text style={[t.caption, styles.soft, styles.numerals]}>
          {batchCountsLine(group.landed, group.notLanded)}
        </Text>
      </View>
      {group.receipts.map((receipt) => (
        <View key={receipt.id} style={styles.line} testID={`vault-receipt-${String(receipt.id)}`}>
          <Text style={[t.body, styles.name]} numberOfLines={1}>
            {receipt.filename}
          </Text>
          <Text style={[t.caption, styles.soft]}>{receiptLine(receipt)}</Text>
        </View>
      ))}
    </View>
  );
};

/** What came in: the receipts, one card per import, and a way to resend what wasn't confirmed. */
const UploadsSection = ({
  answer,
  navigation,
}: {
  answer: VaultPipeline;
  navigation?: DashboardNavigation;
}): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const groups = groupReceipts(answer.recent_uploads, detectDeviceTimezone());
  return (
    <EditorialSection title={VAULT_UPLOADS_HEADING} testID="vault-dashboard-uploads">
      <ResendUnconfirmed answer={answer} navigation={navigation} />
      {groups.length === 0 ? (
        <Text style={[t.body, styles.paragraph]}>{VAULT_DASHBOARD_NOTHING_YET}</Text>
      ) : (
        groups.map((group) => <ReceiptGroupCard key={group.key} group={group} />)
      )}
      {answer.next_before === null ? null : <ShowEarlierUploads />}
    </EditorialSection>
  );
};

/** The next page of receipts, on request, and one line when it didn't load. */
const ShowEarlierUploads = (): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const { loading, failed } = useOlderVaultReceipts();
  return (
    <View style={styles.earlier}>
      <Button
        label={VAULT_UPLOADS_SHOW_EARLIER}
        variant="secondary"
        busy={loading}
        onPress={() => void loadOlderVaultReceipts()}
        testID="vault-uploads-show-earlier"
        style={styles.noticeButton}
      />
      {failed ? (
        <Text
          style={[t.caption, styles.soft, styles.earlierNote]}
          accessibilityLiveRegion="polite"
          testID="vault-uploads-earlier-failed"
        >
          {VAULT_UPLOADS_EARLIER_FAILED}
        </Text>
      ) : null}
    </View>
  );
};

/** One recent file as Creek reports it: where it landed, and each stage it went through. */
const DocumentTrail = ({
  document,
  index,
}: {
  document: VaultDocument;
  index: number;
}): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const trail = document.stages
    .map((stage) => `${documentStageLabel(stage.stage)} ${documentStageMark(stage.outcome)}`)
    .join(' · ');
  return (
    <View
      style={[styles.line, index === 0 ? styles.firstLine : null]}
      testID={`vault-document-${String(index)}`}
    >
      <Text style={[t.body, styles.name]} numberOfLines={1}>
        {document.filename}
      </Text>
      {document.landed_in ? (
        <Text style={[t.caption, styles.soft]}>{landedInLine(document.landed_in)}</Text>
      ) : null}
      <Text style={[t.caption, styles.soft]}>{trail}</Text>
    </View>
  );
};

/**
 * What has been done with the Corpus: the stage table, each row with its own
 * button, then the offer of one more pass over everything. First on the page,
 * because it is where a person can act.
 */
const CreekSection = ({ answer }: { answer: VaultPipeline }): React.JSX.Element => (
  <EditorialSection title={VAULT_CREEK_HEADING} testID="vault-dashboard-creek">
    <PassTable answer={answer} />
    <FixPassesNow answer={answer} />
  </EditorialSection>
);

/** Each recent file as Creek reports it, step by step; nothing when there is none to name. */
const DocumentsSection = ({ answer }: { answer: VaultPipeline }): React.JSX.Element | null => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const documents = answer.vault?.documents ?? [];
  const withheld = withheldLine(answer.vault?.documents_withheld ?? 0);
  if (documents.length === 0 && !withheld) return null;
  return (
    <EditorialSection title={VAULT_DOCUMENTS_HEADING} testID="vault-dashboard-documents">
      <View style={styles.card}>
        {documents.map((document, index) => (
          <DocumentTrail
            key={`${document.filename}-${String(index)}`}
            document={document}
            index={index}
          />
        ))}
        {withheld ? (
          <Text style={[t.caption, styles.soft]} testID="vault-documents-withheld">
            {withheld}
          </Text>
        ) : null}
      </View>
    </EditorialSection>
  );
};

/** A count in tabular numerals, or a quiet dash for none. */
const CountText = ({ count, testID }: { count: number; testID: string }): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  return (
    <Text style={[t.body, styles.count, styles.numerals]} testID={testID}>
      {count > 0 ? String(count) : '—'}
    </Text>
  );
};

/** One folder inside an open area: its name and count, and a line only where it adds one. */
const FolderRow = ({
  folder,
  area,
}: {
  folder: VaultFolder;
  area: VaultArea;
}): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const note = childNote(folder, area);
  return (
    <View style={styles.line} testID={`vault-folder-${folder.path}`}>
      <View style={styles.folderHead}>
        <Text style={[t.body, styles.folderName, styles.folderLabel]}>
          {childLabel(folder.path, area.path)}
        </Text>
        <CountText count={folder.count} testID={`vault-folder-count-${folder.path}`} />
        <View style={styles.chevronRoom} />
      </View>
      {note ? <Text style={[t.caption, styles.soft]}>{note}</Text> : null}
    </View>
  );
};

/** The area's name and total; a button that opens it when it has folders to show. */
const AreaHeader = ({
  area,
  open,
  onToggle,
}: {
  area: VaultArea;
  open: boolean;
  onToggle: () => void;
}): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const label = folderLabel(area.path);
  const row = (
    <>
      <Text style={[t.body, styles.name, styles.folderLabel]}>{label}</Text>
      <CountText count={area.total} testID={`vault-area-count-${area.path}`} />
    </>
  );
  // The chevron trails the count, so every label and line in an area shares the
  // card's left edge; an area with nothing to open keeps the chevron's room, so
  // its count lines up with the rest.
  if (area.children.length === 0) {
    return (
      <View style={styles.areaHead}>
        {row}
        <View style={styles.chevronRoom} />
      </View>
    );
  }
  const Chevron = open ? ChevronDown : ChevronRight;
  return (
    <TouchableOpacity
      onPress={onToggle}
      accessibilityRole="button"
      accessibilityLabel={areaAccessibilityLabel(label, area.total)}
      accessibilityState={{ expanded: open }}
      // React Native Web drops ``accessibilityState.expanded``; the ARIA prop
      // is what a browser's screen reader hears.
      aria-expanded={open}
      style={styles.areaHead}
      testID={`vault-area-toggle-${area.path}`}
    >
      {row}
      <Chevron color={accent.primary} size={NAV_ICON_SIZE} {...decorativeHidden()} />
    </TouchableOpacity>
  );
};

/**
 * One top-level area: a header with its total, then -- folded -- one line that
 * says what it holds or what would fill it. Opened, its folders follow.
 */
const AreaCard = ({ area }: { area: VaultArea }): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const [open, setOpen] = useState(false);
  const toggle = useCallback(() => setOpen((was) => !was), []);
  const summary = areaSummary(area);
  const note = areaNote(area);
  return (
    <View style={styles.card} testID={`vault-area-${area.path}`}>
      <AreaHeader area={area} open={open} onToggle={toggle} />
      {summary ? (
        <Text
          style={[t.caption, styles.soft, styles.numerals]}
          testID={`vault-area-summary-${area.path}`}
        >
          {summary}
        </Text>
      ) : null}
      {note ? (
        <Text style={[t.caption, styles.soft]} testID={`vault-area-note-${area.path}`}>
          {note}
        </Text>
      ) : null}
      {area.indexedCount > 0 ? (
        <Text style={[t.caption, styles.soft]} testID={`vault-area-indexed-${area.path}`}>
          {indexedLine(area.indexedCount)}
        </Text>
      ) : null}
      {open
        ? area.children.map((child) => <FolderRow key={child.path} folder={child} area={area} />)
        : null}
    </View>
  );
};

/** The vault's shape: one card per top-level area, in Creek's own order, folded. */
const ShapeSection = ({ folders }: { folders: readonly VaultFolder[] }): React.JSX.Element => (
  <EditorialSection title={VAULT_SHAPE_HEADING} testID="vault-dashboard-shape">
    {groupFolderAreas(folders).map((area) => (
      <AreaCard key={area.path} area={area} />
    ))}
  </EditorialSection>
);

/** The first read failed: say so, and offer to read again. */
const ReadFailure = ({ onRetry }: { onRetry: () => void }): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  return (
    <View style={styles.notice}>
      <Text style={[t.body, styles.paragraph]} testID="vault-dashboard-read-failure">
        {VAULT_DASHBOARD_READ_FAILURE}
      </Text>
      <Button
        label={VAULT_DASHBOARD_RETRY}
        variant="secondary"
        onPress={onRetry}
        testID="vault-dashboard-retry"
        style={styles.noticeButton}
      />
    </View>
  );
};

/**
 * Everything the answer holds, section by section (#3812): the reach notice
 * first, since it explains an empty table; then what has been done and the
 * whole corpus together, so a person sees whether their Corpus was processed
 * without scrolling past every file; then Praxis, then what came in.
 */
const DashboardBody = ({
  answer,
  navigation,
  waking,
}: {
  answer: VaultPipeline;
  navigation?: DashboardNavigation;
  waking: boolean;
}): React.JSX.Element => (
  <>
    <VaultReachNotice answer={answer} navigation={navigation} waking={waking} />
    <CreekSection answer={answer} />
    <CorpusTotalsSection answer={answer} />
    <VaultPraxisSection
      onOpen={(praxisId) => navigation?.navigate?.('VaultPraxisPage', { praxisId })}
    />
    <UploadsSection answer={answer} navigation={navigation} />
    <DocumentsSection answer={answer} />
    {answer.vault ? <ShapeSection folders={answer.vault.folders} /> : null}
  </>
);

/** What the screen shows before and without an answer. */
const DashboardState = ({
  answer,
  failed,
  reading,
  onRetry,
  navigation,
  waking,
}: {
  answer: VaultPipeline | null;
  failed: boolean;
  reading: boolean;
  onRetry: () => void;
  navigation?: DashboardNavigation;
  waking: boolean;
}): React.JSX.Element => {
  if (answer !== null) {
    return <DashboardBody answer={answer} navigation={navigation} waking={waking} />;
  }
  if (failed && !reading) return <ReadFailure onRetry={onRetry} />;
  return (
    <View style={styles.loading} testID="vault-dashboard-loading">
      <ActivityIndicator color={accent.primary} />
    </View>
  );
};

const VaultDashboardScreen = ({
  navigation,
}: {
  navigation?: DashboardNavigation;
}): React.JSX.Element => {
  const { answer, failed } = useVaultPipeline();
  const { reading, read } = useFocusRead();
  usePipelinePolling(answer);
  const waking = useWakingRetry(answer);
  return (
    <ScreenScaffold scroll testID="vault-dashboard-screen">
      <ScreenHeader
        eyebrow={CORPUS_GROUP_TITLE}
        title={VAULT_DASHBOARD_TITLE}
        titleHidden
        lead={VAULT_DASHBOARD_LEAD}
      />
      <DashboardState
        answer={answer}
        failed={failed}
        reading={reading}
        onRetry={read}
        navigation={navigation}
        waking={waking}
      />
    </ScreenScaffold>
  );
};

const styles = StyleSheet.create({
  paragraph: {
    color: ink.primary,
    marginBottom: rhythm.blockGap,
  },
  soft: {
    color: ink.soft,
  },
  muted: {
    color: ink.muted,
  },
  numerals: {
    fontVariant: ['tabular-nums'],
  },
  notice: {
    backgroundColor: surface.sunken,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.md,
    borderWidth: StyleSheet.hairlineWidth,
    padding: SPACING.lg,
  },
  noticeText: {
    color: ink.primary,
  },
  noticeHint: {
    color: ink.soft,
    fontWeight: '400',
    marginBottom: SPACING.lg,
    marginTop: SPACING.sm,
  },
  noticeButton: {
    alignSelf: 'flex-start',
  },
  card: {
    backgroundColor: surface.raised,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.md,
    borderWidth: StyleSheet.hairlineWidth,
    marginBottom: rhythm.blockGap,
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.md,
  },
  cardHead: {
    alignItems: 'baseline',
    flexDirection: 'row',
    flexWrap: 'wrap',
    justifyContent: 'space-between',
    columnGap: SPACING.md,
    marginBottom: SPACING.xs,
  },
  cardTitle: {
    color: ink.primary,
  },
  line: {
    borderTopColor: surface.hairline,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingVertical: SPACING.sm,
  },
  firstLine: {
    borderTopWidth: 0,
  },
  name: {
    color: ink.primary,
    fontWeight: '600',
  },
  folderHead: {
    alignItems: 'baseline',
    flexDirection: 'row',
    justifyContent: 'space-between',
    columnGap: SPACING.sm,
  },
  stageHead: {
    alignItems: 'baseline',
    columnGap: SPACING.sm,
    flexDirection: 'row',
  },
  tickRoom: {
    alignItems: 'flex-end',
    width: NAV_ICON_SIZE,
  },
  tick: {
    color: ink.primary,
  },
  chevronRoom: {
    width: NAV_ICON_SIZE,
  },
  areaHead: {
    alignItems: 'center',
    columnGap: SPACING.sm,
    flexDirection: 'row',
    minHeight: touchTarget.minimum,
  },
  folderLabel: {
    flex: 1,
    flexShrink: 1,
  },
  folderName: {
    color: ink.primary,
  },
  count: {
    color: ink.primary,
    textAlign: 'right',
  },
  loading: {
    alignItems: 'center',
    paddingVertical: rhythm.sectionGap,
  },
  earlier: {
    marginBottom: rhythm.blockGap,
  },
  earlierNote: {
    marginTop: SPACING.sm,
  },
});

export default VaultDashboardScreen;
