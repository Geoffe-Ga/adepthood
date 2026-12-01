/**
 * Praxis in your Corpus (#3908): every Praxis page the Corpus admits, grouped
 * by how often it is reviewed, each opening to the page itself.
 *
 * Shown only when the Corpus answered the 0.49 listing. Below it, or without
 * the capability, nothing renders here and the stage table's praxis count
 * stands alone, as before. A page a keyword table made says so on its row, and
 * the summary line counts those pages apart, so nothing keyword-made reads as
 * the model's.
 */
import { ChevronRight } from 'lucide-react-native';
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, useWindowDimensions, View } from 'react-native';

import { useVaultPraxis } from './useVaultPraxis';
import {
  PRAXIS_KEYWORD_LABEL,
  praxisCadenceLabel,
  praxisMetaLine,
  praxisSummaryLine,
  VAULT_PRAXIS_HEADING,
} from './vaultPraxisCopy';
import { groupPraxisByCadence, isKeywordMade, type PraxisGroup } from './vaultPraxisModel';

import type { VaultPraxisPage } from '@/api';
import { decorativeHidden } from '@/components/a11yHidden';
import { NAV_ICON_SIZE } from '@/components/drawer/navIcon';
import { EditorialSection } from '@/components/layout/EditorialSection';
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

/** Where a pressed page goes: the page screen, by the id the listing gave. */
export type OpenPraxisPage = (praxisId: string) => void;

/** One page: its title, kind and lifecycle, the keyword label when it applies, and its opening. */
const PraxisRow = ({
  page,
  first,
  onOpen,
}: {
  page: VaultPraxisPage;
  first: boolean;
  onOpen: OpenPraxisPage;
}): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const keyword = isKeywordMade(page);
  const meta = praxisMetaLine(page);
  return (
    <TouchableOpacity
      onPress={() => onOpen(page.praxis_id)}
      accessibilityRole="button"
      accessibilityLabel={[page.title, meta, keyword ? PRAXIS_KEYWORD_LABEL : null]
        .filter(Boolean)
        .join('. ')}
      style={[styles.row, first ? styles.firstRow : null]}
      testID={`vault-praxis-page-${page.praxis_id}`}
    >
      <View style={styles.rowText}>
        <Text style={[t.body, styles.title]}>{page.title}</Text>
        <Text style={[t.caption, styles.soft]}>{meta}</Text>
        {keyword ? (
          <Text
            style={[t.caption, styles.keyword]}
            testID={`vault-praxis-keyword-${page.praxis_id}`}
          >
            {PRAXIS_KEYWORD_LABEL}
          </Text>
        ) : null}
        {page.excerpt ? (
          <Text style={[t.caption, styles.soft]} numberOfLines={2}>
            {page.excerpt}
          </Text>
        ) : null}
      </View>
      <ChevronRight color={accent.primary} size={NAV_ICON_SIZE} {...decorativeHidden()} />
    </TouchableOpacity>
  );
};

/** One cadence: its name, then its pages. */
const PraxisGroupCard = ({
  group,
  onOpen,
}: {
  group: PraxisGroup;
  onOpen: OpenPraxisPage;
}): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  return (
    <View style={styles.card} testID={`vault-praxis-group-${group.cadence}`}>
      <Text style={[t.label, styles.groupTitle]} accessibilityRole="header">
        {praxisCadenceLabel(group.cadence)}
      </Text>
      {group.pages.map((page, index) => (
        <PraxisRow key={page.praxis_id} page={page} first={index === 0} onOpen={onOpen} />
      ))}
    </View>
  );
};

/** The section, or nothing when the Corpus gave no listing. */
export const VaultPraxisSection = ({
  onOpen,
}: {
  onOpen: OpenPraxisPage;
}): React.JSX.Element | null => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const listing = useVaultPraxis();
  if (listing?.vault_status !== 'ok') return null;
  const groups = groupPraxisByCadence(listing.pages);
  return (
    <EditorialSection title={VAULT_PRAXIS_HEADING} testID="vault-praxis">
      <Text style={[t.body, styles.summary, styles.numerals]} testID="vault-praxis-summary">
        {praxisSummaryLine(listing.pages.length, listing.keyword_derived)}
      </Text>
      {groups.map((group) => (
        <PraxisGroupCard key={group.cadence} group={group} onOpen={onOpen} />
      ))}
    </EditorialSection>
  );
};

const styles = StyleSheet.create({
  summary: {
    color: ink.primary,
    marginBottom: rhythm.blockGap,
  },
  numerals: {
    fontVariant: ['tabular-nums'],
  },
  soft: {
    color: ink.soft,
  },
  keyword: {
    color: ink.primary,
    fontStyle: 'italic',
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
  groupTitle: {
    color: ink.primary,
    marginBottom: SPACING.xs,
  },
  row: {
    alignItems: 'center',
    borderTopColor: surface.hairline,
    borderTopWidth: StyleSheet.hairlineWidth,
    columnGap: SPACING.sm,
    flexDirection: 'row',
    minHeight: touchTarget.minimum,
    paddingVertical: SPACING.sm,
  },
  firstRow: {
    borderTopWidth: 0,
  },
  rowText: {
    flex: 1,
    flexShrink: 1,
    rowGap: SPACING.xs,
  },
  title: {
    color: ink.primary,
    fontWeight: '600',
  },
});
