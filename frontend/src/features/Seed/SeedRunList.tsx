/**
 * The Seed run list (#3882): every chosen document, batch by batch, and how far
 * each one got -- built for a run of thousands of files, which is the designed
 * case once the Corpus can be a whole digital life.
 *
 * Three things keep it cheap however long the run is:
 *
 *  - **It is virtualised.** One `SectionList`, batches as sections, hosts the
 *    whole screen: what the screen puts above the run is its header, so the
 *    page still scrolls as one surface, and only the rows near the viewport are
 *    mounted.
 *  - **A row reads its own document.** A row is given an id, subscribes to that
 *    one document in the queue, and is memoised, so a document settling
 *    re-renders its own row and its batch's counts, never its neighbours.
 *  - **A folder's skipped files fold into a line.** Files left on the device
 *    on arrival are counted by reason under their batch's header, with each row
 *    a press away. A folder holding thousands of attachments is not a list of
 *    thousands of "skipped" rows.
 *
 * Accessibility is what it was: each row reads its name and its line, in pick
 * order, under a header that reads where its batch stands. A row whose name is
 * taken by a different document adds its two answers, each a button named for
 * the file (#3992).
 */
import React, { useCallback, useMemo, useState } from 'react';
import {
  SectionList,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  type SectionListData,
  type SectionListRenderItemInfo,
} from 'react-native';

import { SeedRowConflict } from './SeedConflictActions';
import {
  SEED_HIDE_SKIPPED_LABEL,
  SEED_STOP_BATCH_LABEL,
  seedBatchHeaderLine,
  seedShowSkippedLabel,
  seedSkippedFoldLine,
  seedSummaryLine,
} from './seedCopy';
import { seedStatusLine } from './seedJsonExport';
import { SeedRowLanding } from './SeedVaultReceipts';
import type { SeedBatchView } from './useSeedRun';

import { EditorialSection } from '@/components/layout/EditorialSection';
import { accent, BORDER_RADIUS, ink, rhythm, SPACING, surface, touchTarget } from '@/design/tokens';
import { useUploadQueueStore } from '@/store/useUploadQueueStore';

/** The heading over the run, once there is one. */
const RUN_LIST_TITLE = "What you've brought";

/** Rows mounted on first paint: a screen's worth beneath the picker. */
const INITIAL_ROWS = 12;

/** Viewports' worth of rows kept mounted around the visible one. */
const ROW_WINDOW = 7;

/** One batch as a section: its header, and the ids of the rows beneath it. */
interface SeedRunSection {
  key: string;
  batch: SeedBatchView;
  /** Whether its skipped files are shown row by row. */
  expanded: boolean;
  data: readonly string[];
}

/** One document's row: its own name, and the one true thing about it. */
const SeedItemRow = React.memo(function SeedItemRow({
  id,
}: {
  id: string;
}): React.JSX.Element | null {
  const item = useUploadQueueStore((state) => state.run.items[id]);
  if (item === undefined) return null;
  return (
    <View style={styles.row} testID={`seed-item-${item.id}`}>
      <Text style={styles.rowName} numberOfLines={1}>
        {item.name}
      </Text>
      <Text style={styles.rowStatus} testID={`seed-item-status-${item.id}`}>
        {seedStatusLine(item)}
      </Text>
      <SeedRowConflict item={item} />
      <SeedRowLanding item={item} />
    </View>
  );
});

/** A row for the list, by its document's id. */
const renderRow = ({
  item,
}: SectionListRenderItemInfo<string, SeedRunSection>): React.JSX.Element => (
  <SeedItemRow id={item} />
);

/** Each row is keyed by its document's id, which is unique across the run. */
const rowKey = (id: string): string => id;

/** The ids left once the skipped files are folded away, worked out once per batch. */
const listedIdsCache = new WeakMap<readonly string[], readonly string[]>();

/** A batch's rows with its skipped files folded into the header's line. */
function listedIds(batch: SeedBatchView): readonly string[] {
  if (batch.skippedIds.length === 0) return batch.ids;
  const cached = listedIdsCache.get(batch.ids);
  if (cached !== undefined) return cached;
  const skipped = new Set(batch.skippedIds);
  const listed = batch.ids.filter((id) => !skipped.has(id));
  listedIdsCache.set(batch.ids, listed);
  return listed;
}

/** The line a batch's skipped files fold into, and the way to see them each. */
const SkippedFold = ({
  batch,
  expanded,
  onToggle,
}: {
  batch: SeedBatchView;
  expanded: boolean;
  onToggle: (_batchId: string) => void;
}): React.JSX.Element | null => {
  const line = seedSkippedFoldLine(batch.counts);
  if (line === null) return null;
  const label = expanded ? SEED_HIDE_SKIPPED_LABEL : seedShowSkippedLabel(batch.skippedIds.length);
  return (
    <>
      <Text style={styles.batchCounts} testID={`seed-batch-skipped-${batch.id}`}>
        {line}
      </Text>
      <TouchableOpacity
        onPress={() => onToggle(batch.id)}
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityState={{ expanded }}
        style={styles.action}
        testID={`seed-batch-skipped-toggle-${batch.id}`}
      >
        <Text style={styles.actionText}>{label}</Text>
      </TouchableOpacity>
    </>
  );
};

interface SeedBatchHeaderProps {
  section: SeedRunSection;
  onStop: (_batchId: string) => void;
  onToggle: (_batchId: string) => void;
}

/** One batch's header: where it stands, its skipped files, and the way to stop it. */
const SeedBatchHeader = ({
  section,
  onStop,
  onToggle,
}: SeedBatchHeaderProps): React.JSX.Element => {
  const { batch, expanded } = section;
  return (
    <View style={styles.batchHeader} testID={`seed-batch-${batch.id}`}>
      <Text style={styles.batchHeaderText} testID={`seed-batch-header-${batch.id}`}>
        {seedBatchHeaderLine({
          name: batch.name,
          state: batch.state,
          total: batch.tally.total,
          remaining: batch.remaining,
        })}
      </Text>
      <Text style={styles.batchCounts} testID={`seed-batch-counts-${batch.id}`}>
        {seedSummaryLine(batch.tally)}
      </Text>
      {batch.remaining > 0 ? (
        <TouchableOpacity
          onPress={() => onStop(batch.id)}
          accessibilityRole="button"
          accessibilityLabel={SEED_STOP_BATCH_LABEL}
          style={styles.action}
          testID={`seed-batch-stop-${batch.id}`}
        >
          <Text style={styles.actionText}>{SEED_STOP_BATCH_LABEL}</Text>
        </TouchableOpacity>
      ) : null}
      <SkippedFold batch={batch} expanded={expanded} onToggle={onToggle} />
    </View>
  );
};

/** Which batches have their skipped files shown, and the way to flip one. */
function useExpandedBatches(): [ReadonlySet<string>, (_batchId: string) => void] {
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(() => new Set());
  const toggle = useCallback((batchId: string) => {
    setExpanded((current) => {
      const next = new Set(current);
      if (!next.delete(batchId)) next.add(batchId);
      return next;
    });
  }, []);
  return [expanded, toggle];
}

interface SeedRunListProps {
  /** The run's batches, oldest first. */
  batches: readonly SeedBatchView[];
  /** Stop one batch (#3772). */
  onStop: (_batchId: string) => void;
  /** Everything the screen shows above the run, scrolled with it. */
  header: React.ReactElement | null;
}

/**
 * The screen's one scrolling surface: `header`, then, once anything has been
 * chosen, the run batch by batch with only the rows near the viewport mounted.
 */
export function SeedRunList({ batches, onStop, header }: SeedRunListProps): React.JSX.Element {
  const [expanded, toggle] = useExpandedBatches();
  const sections = useMemo(
    () =>
      batches.map((batch) => {
        const shown = expanded.has(batch.id);
        return {
          key: batch.id,
          batch,
          expanded: shown,
          data: shown ? batch.ids : listedIds(batch),
        };
      }),
    [batches, expanded],
  );
  const renderHeader = useCallback(
    ({ section }: { section: SectionListData<string, SeedRunSection> }) => (
      <SeedBatchHeader section={section} onStop={onStop} onToggle={toggle} />
    ),
    [onStop, toggle],
  );
  return (
    <SectionList<string, SeedRunSection>
      sections={sections}
      keyExtractor={rowKey}
      renderItem={renderRow}
      renderSectionHeader={renderHeader}
      stickySectionHeadersEnabled={false}
      initialNumToRender={INITIAL_ROWS}
      windowSize={ROW_WINDOW}
      ListHeaderComponent={
        <>
          {header}
          {batches.length > 0 ? (
            <EditorialSection title={RUN_LIST_TITLE} testID="seed-run-list">
              {null}
            </EditorialSection>
          ) : null}
        </>
      }
      contentContainerStyle={styles.listContent}
      testID="seed-run-scroll"
    />
  );
}

const styles = StyleSheet.create({
  listContent: {
    flexGrow: 1,
    // Clear the BottomFade veil so the final row is never masked.
    paddingBottom: rhythm.bottomFadeHeight,
  },
  action: {
    alignSelf: 'flex-start',
    justifyContent: 'center',
    minHeight: touchTarget.minimum,
  },
  actionText: {
    color: accent.primary,
    fontWeight: '600',
  },
  batchHeader: {
    marginTop: SPACING.md,
  },
  batchHeaderText: {
    color: ink.primary,
    fontWeight: '600',
  },
  batchCounts: {
    color: ink.soft,
    marginTop: SPACING.xs,
  },
  row: {
    backgroundColor: surface.raised,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.md,
    borderWidth: StyleSheet.hairlineWidth,
    marginTop: SPACING.sm,
    minHeight: touchTarget.minimum,
    padding: SPACING.md,
  },
  rowName: {
    color: ink.primary,
    fontWeight: '600',
  },
  rowStatus: {
    color: ink.soft,
    marginTop: SPACING.xs,
  },
});
