/**
 * A quiet reading of the compiled pages this entry touched in the writer's
 * Corpus. It lives beside the journal page, not in its margin: praxis, eddies
 * and threads describe corpus-level patterns rather than a span of the current
 * entry. A letter carries the same panel under its text (#3778), flush with the
 * letter's own margins.
 *
 * Its praxis pages stay with the entry: they come back when it is opened again,
 * and each opens to the page itself (#4210).
 */
import { ChevronRight } from 'lucide-react-native';
import React, { useContext, useState } from 'react';
import {
  ScrollView,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  useWindowDimensions,
} from 'react-native';

import { EntryPraxisContext } from './entryPraxisContext';
import type { EntryPraxisReach } from './useEntryPraxis';

import type { RelatedEddy, RelatedPraxis, RelatedThread, VaultPraxisPage } from '@/api';
import { decorativeHidden } from '@/components/a11yHidden';
import { NAV_ICON_SIZE } from '@/components/drawer/navIcon';
import {
  BORDER_RADIUS,
  SPACING,
  accent,
  contentLayout,
  editorialType,
  ink,
  journalSheet,
  surface,
  surfaceShadow,
  touchTarget,
} from '@/design/tokens';
import {
  PRAXIS_DID_NOT_LOAD,
  PRAXIS_STILL_LOADING,
  praxisMetaLine,
} from '@/features/Settings/vaultPraxisCopy';

export interface FromYourCreekPanelProps {
  praxis: RelatedPraxis[];
  eddies: RelatedEddy[];
  /** Narrative threads the entry belongs to (#3778); none by default. */
  threads?: RelatedThread[];
  /**
   * Where the panel sits: beside the journal page on its desk (the default), or
   * inside a letter's card, flush with the letter's own margins (#3778).
   */
  placement?: 'desk' | 'letter';
}

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
] as const;

/** Keep enough of the journal page visible to make collapse an obvious choice. */
const MAX_EXPANDED_VIEWPORT_RATIO = 0.6;

/**
 * Section headings. Praxis and Eddies are the vault's own words for these
 * pages, so each heading keeps the name and says in plain words what it is —
 * a bare term would ask the writer to already know the vocabulary.
 */
const PRAXIS_HEADING = "Praxis — what you're putting into practice";
const EDDIES_HEADING = 'Eddies — where your writing keeps circling';
const THREADS_HEADING = 'Threads — the currents your writing is part of';

/** A thread's lifecycle in plain words, so a status never reads as a verdict. */
const THREAD_STATUS_LABELS: Record<RelatedThread['status'], string> = {
  active: 'still running',
  dormant: 'quiet for now',
  resolved: 'has run its course',
};

/** One praxis row: a page a pass or a letter named, with its id once that is known. */
type PraxisRowItem = RelatedPraxis & Partial<Pick<VaultPraxisPage, 'praxis_id'>>;

function isSamePage(one: PraxisRowItem, other: PraxisRowItem): boolean {
  return one.title === other.title && one.praxis_type === other.praxis_type;
}

/**
 * The rows to show: what was named here, each as the entry's own listing has it,
 * then -- beside the page, not under a letter -- the rest of the entry's pages.
 */
function praxisRows(
  named: RelatedPraxis[],
  kept: VaultPraxisPage[],
  withTheRest: boolean,
): PraxisRowItem[] {
  const rows: PraxisRowItem[] = named.map(
    (item) => kept.find((page) => isSamePage(page, item)) ?? item,
  );
  if (!withTheRest) return rows;
  return [...rows, ...kept.filter((page) => !rows.some((row) => isSamePage(row, page)))];
}

/** Read a contract date without timezone conversion moving it into another month. */
function formedMonth(formed: string): string | null {
  const match = /^\d{4}-(\d{2})-\d{2}/.exec(formed);
  if (match == null) return null;
  const monthIndex = Number(match[1]) - 1;
  return MONTHS[monthIndex] ?? null;
}

function eddyCaption(eddy: RelatedEddy): string {
  const noun = eddy.fragment_count === 1 ? 'piece of your writing' : 'pieces of your writing';
  const month = formedMonth(eddy.formed);
  return `${eddy.fragment_count} ${noun}${month == null ? '' : ` since ${month}`}`;
}

/** Join screen-reader phrases without doubling punctuation from vault prose. */
function sentence(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) return '';
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/** One page: its title, what kind it is and how it opens; pressed, it opens in full. */
function PraxisRow({ item }: { item: PraxisRowItem }): React.JSX.Element {
  const { open } = useContext(EntryPraxisContext);
  const meta = praxisMetaLine(item);
  const label = [item.title, meta, item.excerpt].map(sentence).filter(Boolean).join(' ');
  const words = (
    <View style={styles.pageWords}>
      <Text style={styles.pageTitle}>{item.title}</Text>
      <Text style={styles.caption}>{meta}</Text>
      {item.excerpt.length === 0 ? null : <Text style={styles.prose}>{item.excerpt}</Text>}
    </View>
  );
  const praxisId = item.praxis_id;
  if (praxisId === undefined || open === undefined) {
    return (
      <View style={styles.page} accessible accessibilityRole="summary" accessibilityLabel={label}>
        {words}
      </View>
    );
  }
  return (
    <TouchableOpacity
      style={[styles.page, styles.opens]}
      onPress={() => open(praxisId)}
      accessibilityRole="button"
      accessibilityLabel={label}
      testID={`from-your-creek-praxis-${praxisId}`}
    >
      {words}
      <ChevronRight color={accent.primary} size={NAV_ICON_SIZE} {...decorativeHidden()} />
    </TouchableOpacity>
  );
}

/** What is said while the entry's pages have not come; nothing once they have. */
const REACH_LINES: Record<EntryPraxisReach, string | null> = {
  ready: null,
  loading: PRAXIS_STILL_LOADING,
  stopped: PRAXIS_DID_NOT_LOAD,
};

function PraxisPages({
  items,
  reachLine,
}: {
  items: PraxisRowItem[];
  reachLine: string | null;
}): React.JSX.Element | null {
  if (items.length === 0 && reachLine === null) return null;
  return (
    <View style={styles.section} testID="from-your-creek-praxis">
      <Text style={styles.sectionHeading}>{PRAXIS_HEADING}</Text>
      {items.map((item, index) => (
        <PraxisRow key={`${item.title}-${index}`} item={item} />
      ))}
      {reachLine === null ? null : (
        <Text
          style={styles.reachLine}
          accessibilityLiveRegion="polite"
          testID="from-your-creek-praxis-reach"
        >
          {reachLine}
        </Text>
      )}
    </View>
  );
}

function EddyPages({ items }: { items: RelatedEddy[] }): React.JSX.Element | null {
  if (items.length === 0) return null;
  return (
    <View style={styles.section} testID="from-your-creek-eddies">
      <Text style={styles.sectionHeading}>{EDDIES_HEADING}</Text>
      {items.map((item, index) => {
        const caption = eddyCaption(item);
        const accessibilityLabel = [item.title, item.description, caption]
          .map(sentence)
          .filter(Boolean)
          .join(' ');
        return (
          <View
            key={`${item.title}-${index}`}
            style={styles.page}
            accessible
            accessibilityRole="summary"
            accessibilityLabel={accessibilityLabel}
          >
            <Text style={styles.pageTitle}>{item.title}</Text>
            {item.description.length === 0 ? null : (
              <Text style={styles.prose}>{item.description}</Text>
            )}
            <Text style={styles.caption}>{caption}</Text>
          </View>
        );
      })}
    </View>
  );
}

function ThreadPages({ items }: { items: RelatedThread[] }): React.JSX.Element | null {
  if (items.length === 0) return null;
  return (
    <View style={styles.section} testID="from-your-creek-threads">
      <Text style={styles.sectionHeading}>{THREADS_HEADING}</Text>
      {items.map((item) => {
        const status = THREAD_STATUS_LABELS[item.status];
        return (
          <View
            key={item.id}
            style={styles.page}
            accessible
            accessibilityRole="summary"
            accessibilityLabel={`${sentence(item.title)} A thread, ${status}.`}
          >
            <Text style={styles.pageTitle}>{item.title}</Text>
            <Text style={styles.caption}>{status}</Text>
          </View>
        );
      })}
    </View>
  );
}

/** The panel's one line: its name, and how much is in it, or only what kind while none has come. */
function PanelToggle({
  pageCount,
  expanded,
  onToggle,
}: {
  pageCount: number;
  expanded: boolean;
  onToggle: () => void;
}): React.JSX.Element {
  return (
    <TouchableOpacity
      style={styles.toggle}
      onPress={onToggle}
      accessibilityRole="button"
      accessibilityState={{ expanded }}
      accessibilityLabel={`${expanded ? 'Collapse' : 'Expand'} related pages from your Corpus`}
      testID="from-your-creek-toggle"
    >
      <Text style={styles.toggleTitle} testID="from-your-creek-title">
        From your Corpus
      </Text>
      <Text style={styles.toggleCount}>
        {pageCount === 0 ? 'Praxis' : `${pageCount} ${pageCount === 1 ? 'page' : 'pages'}`}
      </Text>
    </TouchableOpacity>
  );
}

/** Collapsed by default, following the sources panel's invitation-to-expand. */
function FromYourCreekPanel({
  praxis,
  eddies,
  threads = [],
  placement = 'desk',
}: FromYourCreekPanelProps): React.JSX.Element | null {
  const [expanded, setExpanded] = useState(false);
  const { height } = useWindowDimensions();
  const kept = useContext(EntryPraxisContext);
  const beside = placement === 'desk';
  const rows = praxisRows(praxis, kept.pages, beside);
  const reachLine = beside ? REACH_LINES[kept.reach] : null;
  const pageCount = rows.length + eddies.length + threads.length;
  if (pageCount === 0 && reachLine === null) return null;

  return (
    <View
      style={placement === 'letter' ? styles.letterBand : styles.band}
      testID="from-your-creek-band"
    >
      <View style={styles.panel} testID="from-your-creek">
        <PanelToggle
          pageCount={pageCount}
          expanded={expanded}
          onToggle={() => setExpanded((value) => !value)}
        />
        {expanded ? (
          <ScrollView
            style={[styles.body, { maxHeight: height * MAX_EXPANDED_VIEWPORT_RATIO }]}
            contentContainerStyle={styles.bodyContent}
            nestedScrollEnabled
            testID="from-your-creek-body"
          >
            <PraxisPages items={rows} reachLine={reachLine} />
            <EddyPages items={eddies} />
            <ThreadPages items={threads} />
          </ScrollView>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  band: {
    width: '100%',
    maxWidth: contentLayout.maxWidth,
    alignSelf: 'center',
    paddingHorizontal: journalSheet.deskPaddingH,
    paddingTop: SPACING.sm,
  },
  letterBand: {
    width: '100%',
    paddingHorizontal: 0,
    paddingTop: SPACING.md,
  },
  panel: {
    backgroundColor: surface.raised,
    borderRadius: BORDER_RADIUS.lg,
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: surface.hairline,
    ...surfaceShadow.card,
  },
  toggle: {
    minHeight: touchTarget.minimum,
    paddingHorizontal: SPACING.md,
    paddingVertical: SPACING.sm,
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: SPACING.md,
  },
  toggleTitle: {
    ...editorialType.action,
    color: ink.primary,
    flex: 1,
  },
  toggleCount: {
    ...editorialType.action,
    color: accent.primary,
    flexShrink: 1,
    textAlign: 'right',
  },
  body: {
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: surface.hairline,
  },
  bodyContent: {
    paddingHorizontal: SPACING.md,
    paddingTop: SPACING.md,
  },
  section: {
    marginBottom: SPACING.md,
  },
  sectionHeading: {
    ...editorialType.caption,
    color: ink.muted,
    textTransform: 'uppercase',
    marginBottom: SPACING.sm,
  },
  page: {
    backgroundColor: surface.sunken,
    borderRadius: BORDER_RADIUS.md,
    padding: SPACING.md,
    marginBottom: SPACING.sm,
  },
  opens: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: SPACING.sm,
    minHeight: touchTarget.minimum,
  },
  pageWords: {
    flexShrink: 1,
    flexGrow: 1,
  },
  reachLine: {
    ...editorialType.note,
    color: ink.soft,
  },
  pageTitle: {
    ...editorialType.note,
    color: ink.primary,
    fontWeight: '600',
  },
  caption: {
    ...editorialType.caption,
    color: ink.muted,
    paddingTop: SPACING.xs,
  },
  prose: {
    ...editorialType.note,
    color: ink.soft,
    paddingTop: SPACING.xs,
  },
});

export default FromYourCreekPanel;
