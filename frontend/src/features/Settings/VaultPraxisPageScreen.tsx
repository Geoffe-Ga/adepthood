/**
 * One Praxis page from your Corpus (#3908), opened from Praxis in your Corpus.
 *
 * Renders ``GET /vault/praxis/{praxis_id}``: the page's kind and lifecycle, the
 * keyword label when a keyword table made either judgment, the page's own
 * markdown, and what it was drawn from. A source that is one of the reader's
 * own journal entries opens that entry; any other is shown by its title alone.
 *
 * A page the Corpus will not serve here (``404 praxis_not_available``) says it
 * is not available -- never that it is gone. A Corpus that cannot be reached
 * (``503``) shows the dashboard's own outage sentence. The answer is bound to
 * the account and session it was asked under.
 */
import { useFocusEffect } from '@react-navigation/native';
import { ChevronRight } from 'lucide-react-native';
import React, { useCallback, useState } from 'react';
import {
  ActivityIndicator,
  StyleSheet,
  Text,
  TouchableOpacity,
  useWindowDimensions,
  View,
} from 'react-native';

import { VAULT_DASHBOARD_RETRY, VAULT_DASHBOARD_UNREACHABLE } from './vaultDashboardCopy';
import {
  PRAXIS_DRAWN_FROM,
  PRAXIS_KEYWORD_LABEL,
  PRAXIS_NOT_AVAILABLE,
  PRAXIS_READ_FAILURE,
  praxisCadenceLabel,
  praxisMetaLine,
} from './vaultPraxisCopy';
import { isKeywordMade } from './vaultPraxisModel';

import { ApiError, vault, type VaultPraxisDetail } from '@/api';
import { captureAuthScope, isAuthScopeCurrent } from '@/api/sessionToken';
import { decorativeHidden } from '@/components/a11yHidden';
import { Button } from '@/components/Button';
import { NAV_ICON_SIZE } from '@/components/drawer/navIcon';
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
import ReadOnlyMarkdownText from '@/features/Journal/ReadOnlyMarkdownText';

const HTTP_NOT_FOUND = 404;
const HTTP_SERVICE_UNAVAILABLE = 503;

type PageRead =
  | { kind: 'loading' }
  | { kind: 'page'; detail: VaultPraxisDetail }
  | { kind: 'not_available' }
  | { kind: 'unreachable' }
  | { kind: 'failed' };

/** How a failed read reads: a refused id, an unreachable Corpus, or anything else. */
export function failedRead(error: unknown): PageRead {
  if (error instanceof ApiError && error.status === HTTP_NOT_FOUND)
    return { kind: 'not_available' };
  if (error instanceof ApiError && error.status === HTTP_SERVICE_UNAVAILABLE) {
    return { kind: 'unreachable' };
  }
  return { kind: 'failed' };
}

/** Read the page on every focus, keeping only an answer that is still this account's. */
function usePraxisPageRead(praxisId: string): { read: PageRead; retry: () => void } {
  const [read, setRead] = useState<PageRead>({ kind: 'loading' });
  const load = useCallback(() => {
    const scope = captureAuthScope();
    let live = true;
    setRead({ kind: 'loading' });
    vault.praxisPage(praxisId).then(
      (detail) => {
        if (live && isAuthScopeCurrent(scope)) setRead({ kind: 'page', detail });
      },
      (error: unknown) => {
        if (live && isAuthScopeCurrent(scope)) setRead(failedRead(error));
      },
    );
    return () => {
      live = false;
    };
  }, [praxisId]);
  useFocusEffect(load);
  return { read, retry: load };
}

interface PraxisPageNavigation {
  navigate?: (_screen: 'JournalEntry', _params: { entryId: number }) => void;
}

/** One source: a link to the reader's own entry, or its title alone. */
const SourceRow = ({
  source,
  index,
  navigation,
}: {
  source: VaultPraxisDetail['page']['sources'][number];
  index: number;
  navigation?: PraxisPageNavigation;
}): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const at = String(index);
  const entryId = source.journal_entry_id;
  if (entryId === null) {
    return (
      <View style={[styles.sourceRow, index === 0 ? styles.firstRow : null]}>
        <Text style={[t.body, styles.sourceTitle]} testID={`praxis-source-${at}`}>
          {source.title}
        </Text>
      </View>
    );
  }
  return (
    <TouchableOpacity
      onPress={() => navigation?.navigate?.('JournalEntry', { entryId })}
      accessibilityRole="link"
      accessibilityLabel={source.title}
      style={[styles.sourceRow, index === 0 ? styles.firstRow : null]}
      testID={`praxis-source-link-${at}`}
    >
      <Text style={[t.body, styles.sourceLink]} testID={`praxis-source-${at}`}>
        {source.title}
      </Text>
      <ChevronRight color={accent.primary} size={NAV_ICON_SIZE} {...decorativeHidden()} />
    </TouchableOpacity>
  );
};

/** The page itself: its kind, the keyword label, its markdown, and its sources. */
const PraxisPageBody = ({
  detail,
  navigation,
}: {
  detail: VaultPraxisDetail;
  navigation?: PraxisPageNavigation;
}): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const { page, markdown } = detail;
  return (
    <>
      <ScreenHeader
        eyebrow={praxisCadenceLabel(page.cadence)}
        title={page.title}
        testID="praxis-page-header"
      />
      <Text style={[t.label, styles.meta]} testID="praxis-page-meta">
        {praxisMetaLine(page)}
      </Text>
      {isKeywordMade(page) ? (
        <Text style={[t.caption, styles.keyword]} testID="praxis-page-keyword">
          {PRAXIS_KEYWORD_LABEL}
        </Text>
      ) : null}
      <View style={styles.body}>
        <ReadOnlyMarkdownText
          body={markdown}
          style={[t.body, styles.markdown]}
          testID="praxis-page-markdown"
        />
      </View>
      {page.sources.length > 0 ? (
        <EditorialSection title={PRAXIS_DRAWN_FROM} testID="praxis-page-sources">
          <View style={styles.card}>
            {page.sources.map((source, index) => (
              <SourceRow
                key={`${source.title}-${String(index)}`}
                source={source}
                index={index}
                navigation={navigation}
              />
            ))}
          </View>
        </EditorialSection>
      ) : null}
    </>
  );
};

/** A sentence for a page that could not be opened, and a way to try again where it helps. */
const PageNotice = ({
  read,
  onRetry,
}: {
  read: Exclude<PageRead, { kind: 'loading' } | { kind: 'page' }>;
  onRetry: () => void;
}): React.JSX.Element => {
  const { width } = useWindowDimensions();
  const t = typeRamp(width);
  const words = {
    not_available: PRAXIS_NOT_AVAILABLE,
    unreachable: VAULT_DASHBOARD_UNREACHABLE,
    failed: PRAXIS_READ_FAILURE,
  }[read.kind];
  return (
    <View style={styles.notice} testID={`praxis-page-${read.kind.replace('_', '-')}`}>
      <Text style={[t.body, styles.noticeText]}>{words}</Text>
      {read.kind === 'not_available' ? null : (
        <Button
          label={VAULT_DASHBOARD_RETRY}
          variant="secondary"
          onPress={onRetry}
          testID="praxis-page-retry"
          style={styles.noticeButton}
        />
      )}
    </View>
  );
};

const VaultPraxisPageScreen = ({
  route,
  navigation,
}: {
  route: { params: { praxisId: string } };
  navigation?: PraxisPageNavigation;
}): React.JSX.Element => {
  const { read, retry } = usePraxisPageRead(route.params.praxisId);
  return (
    <ScreenScaffold scroll testID="praxis-page-screen">
      {read.kind === 'loading' ? (
        <View style={styles.loading} testID="praxis-page-loading">
          <ActivityIndicator color={accent.primary} />
        </View>
      ) : null}
      {read.kind === 'page' ? (
        <PraxisPageBody detail={read.detail} navigation={navigation} />
      ) : null}
      {read.kind !== 'loading' && read.kind !== 'page' ? (
        <PageNotice read={read} onRetry={retry} />
      ) : null}
    </ScreenScaffold>
  );
};

const styles = StyleSheet.create({
  meta: {
    color: ink.soft,
    fontWeight: '400',
  },
  keyword: {
    color: ink.primary,
    fontStyle: 'italic',
    marginTop: SPACING.xs,
  },
  body: {
    marginTop: rhythm.blockGap,
  },
  markdown: {
    color: ink.primary,
  },
  card: {
    backgroundColor: surface.raised,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.md,
    borderWidth: StyleSheet.hairlineWidth,
    paddingHorizontal: SPACING.lg,
    paddingVertical: SPACING.xs,
  },
  sourceRow: {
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
  sourceTitle: {
    color: ink.primary,
    flex: 1,
  },
  sourceLink: {
    color: accent.primary,
    flex: 1,
    textDecorationLine: 'underline',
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
  noticeButton: {
    alignSelf: 'flex-start',
    marginTop: SPACING.lg,
  },
  loading: {
    alignItems: 'center',
    paddingVertical: rhythm.sectionGap,
  },
});

export default VaultPraxisPageScreen;
