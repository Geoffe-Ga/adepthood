/**
 * "Try to fix now" on the Corpus dashboard: the two places a person can act on
 * something that did not finish.
 *
 * * Passes. Wherever a stage's newest pass is partly done, didn't finish,
 *   didn't say, or is waiting -- or Creek's whole-corpus counts leave files
 *   partly done -- one press asks the server for another pass over everything
 *   now (``POST /vault/pipeline/run``). Hidden while a pass is going: the page
 *   is already following that one. A press re-reads the dashboard, so the
 *   pass it queued shows as running and the screen's own polling follows it.
 * * Files that couldn't be confirmed. The server keeps no copy of a file, so
 *   there is nothing it could send again; the fix is the person sending it
 *   again from Seed, which is safe because a re-sent file is kept once.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, useWindowDimensions, View } from 'react-native';

import { refreshVaultPipeline } from './useVaultPipeline';
import {
  FIX_NOW_FAILED,
  FIX_NOW_LABEL,
  FIX_NOW_LEAD,
  FIX_NOW_STARTED,
  fixNowRefusalLine,
  resendUnconfirmedLine,
} from './vaultDashboardCopy';
import { canTryToFix, sentSummary } from './vaultDashboardModel';

import { ApiError, vault, type VaultPipeline } from '@/api';
import { Button } from '@/components/Button';
import { ink, rhythm, SPACING, type as typeRamp } from '@/design/tokens';
import type { RootStackParamList } from '@/navigation/RootStack';

/** The sentence a press came back with. */
function refusalOf(error: unknown): string {
  return error instanceof ApiError ? fixNowRefusalLine(error.status, error.detail) : FIX_NOW_FAILED;
}

/** One press, one request; then the dashboard is read again so its polling can follow. */
function useFixNow(): { pending: boolean; note: string | null; press: () => void } {
  const [pending, setPending] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const settle = useCallback((sentence: string) => {
    if (!mounted.current) return;
    setNote(sentence);
    setPending(false);
    void refreshVaultPipeline();
  }, []);
  const press = useCallback(() => {
    setPending(true);
    void vault.runPipeline().then(
      () => settle(FIX_NOW_STARTED),
      (error: unknown) => settle(refusalOf(error)),
    );
  }, [settle]);
  return { pending, note, press };
}

/** The pass half: offered when something is short of done and nothing is going. */
export function FixPassesNow({ answer }: { answer: VaultPipeline }): React.JSX.Element | null {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const { pending, note, press } = useFixNow();
  const offered = canTryToFix(answer);
  if (!offered && note === null) return null;
  return (
    <View style={styles.block} testID="vault-fix-now">
      {offered ? (
        <>
          <Text style={[t.body, styles.lead]}>{FIX_NOW_LEAD}</Text>
          <Button
            label={FIX_NOW_LABEL}
            variant="secondary"
            onPress={press}
            busy={pending}
            disabled={pending}
            testID="vault-fix-now-button"
            style={styles.button}
          />
        </>
      ) : null}
      {note ? (
        <Text
          style={[t.caption, styles.note]}
          accessibilityLiveRegion="polite"
          testID="vault-fix-now-note"
        >
          {note}
        </Text>
      ) : null}
    </View>
  );
}

interface SeedNavigation {
  navigate?: (_screen: keyof RootStackParamList) => void;
}

/** The receipts half: files that couldn't be confirmed are sent again from Seed. */
export function ResendUnconfirmed({
  answer,
  navigation,
}: {
  answer: VaultPipeline;
  navigation?: SeedNavigation;
}): React.JSX.Element | null {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const { unconfirmed } = sentSummary(answer.totals.sent);
  if (unconfirmed === 0) return null;
  return (
    <View style={styles.block} testID="vault-resend-unconfirmed">
      <Text style={[t.body, styles.lead]}>{resendUnconfirmedLine(unconfirmed)}</Text>
      <Button
        label={FIX_NOW_LABEL}
        variant="secondary"
        onPress={() => navigation?.navigate?.('SeedCorpus')}
        testID="vault-resend-unconfirmed-button"
        style={styles.button}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  block: {
    marginBottom: rhythm.blockGap,
  },
  lead: {
    color: ink.primary,
    marginBottom: SPACING.sm,
  },
  button: {
    alignSelf: 'flex-start',
  },
  note: {
    color: ink.soft,
    marginTop: SPACING.sm,
  },
});
