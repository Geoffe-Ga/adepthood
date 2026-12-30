/**
 * Where each file of a Seed run landed (#3776): the receipt on a landed row
 * ("Landed in Writing · Substack"), and, once the run is done, the way to the
 * "Your vault" dashboard that says what Creek has done with them.
 *
 * Kept apart from the run itself on purpose. The run's state machine knows a
 * row's name and status and nothing else, and these read the dashboard's own
 * receipts (``GET /vault/pipeline``) through the store the dashboard shares, so
 * the row and the dashboard it links to can never disagree.
 *
 * A row claims a folder only when the receipts say so unambiguously (see
 * :func:`landedFolderFor`): a vault that cannot say yet, or two files of one
 * name in different folders, leave the row's own "in your vault" line to speak.
 */
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import React, { useEffect, useRef } from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';

import type { SeedItem } from './seedRun';

import { accent, ink, SPACING, touchTarget } from '@/design/tokens';
import {
  loadVaultReceiptsFor,
  refreshVaultPipeline,
  useVaultPipeline,
} from '@/features/Settings/useVaultPipeline';
import { landedInLine, SEED_SEE_WHERE_LABEL } from '@/features/Settings/vaultDashboardCopy';
import { landedFolderFor } from '@/features/Settings/vaultDashboardModel';
import type { RootStackParamList } from '@/navigation/RootStack';

/** The run status a vault answers a document it took with. */
const VAULT_LANDED = 'ingested';

/** "Landed in Writing · Substack" under a landed row, when the receipts can say. */
export const SeedRowLanding = ({ item }: { item: SeedItem }): React.JSX.Element | null => {
  const { answer } = useVaultPipeline();
  if (item.status !== VAULT_LANDED || answer === null) return null;
  // A document kept beside a same-named one has its receipt under the name it
  // landed as (#3992), not the one it was picked under.
  const folder = landedFolderFor(answer.recent_uploads, item.storedAs ?? item.name);
  if (folder === null) return null;
  return (
    <Text style={styles.landed} testID={`seed-item-landed-${item.id}`}>
      {landedInLine(folder)}
    </Text>
  );
};

/**
 * Once a run has finished with something in the vault: read the receipts (so
 * the rows above can say where each landed) and offer the dashboard. Read again
 * whenever more have landed, never while documents are still going over. A run
 * longer than the newest page reads back far enough to hold a receipt for each
 * of its landed rows (#3883).
 *
 * Given the count of what landed rather than the rows (#3882): the names are
 * asked for only when the receipts are read, so a run of thousands is not
 * walked on every update to find them.
 */
export const SeedVaultReceiptsLink = ({
  landed,
  landedNames,
  isSending,
}: {
  landed: number;
  landedNames: () => readonly string[];
  isSending: boolean;
}): React.JSX.Element | null => {
  const navigation = useNavigation<NativeStackNavigationProp<RootStackParamList>>();
  const names = useRef(landedNames);
  names.current = landedNames;
  const finished = !isSending && landed > 0;
  useEffect(() => {
    if (!finished) return;
    void refreshVaultPipeline().then((read) =>
      read ? loadVaultReceiptsFor(names.current()) : undefined,
    );
  }, [finished, landed]);
  if (!finished) return null;
  return (
    <TouchableOpacity
      onPress={() => navigation.navigate('VaultDashboard')}
      accessibilityRole="button"
      accessibilityLabel={SEED_SEE_WHERE_LABEL}
      style={styles.link}
      testID="seed-open-vault-dashboard"
    >
      <Text style={styles.linkText}>{SEED_SEE_WHERE_LABEL}</Text>
    </TouchableOpacity>
  );
};

const styles = StyleSheet.create({
  landed: {
    color: ink.soft,
    marginTop: SPACING.xs,
  },
  link: {
    alignSelf: 'flex-start',
    justifyContent: 'center',
    marginTop: SPACING.sm,
    minHeight: touchTarget.minimum,
  },
  linkText: {
    color: accent.primary,
    fontWeight: '600',
  },
});
