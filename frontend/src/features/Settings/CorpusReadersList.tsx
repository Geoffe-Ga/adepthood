/**
 * ``CorpusReadersList`` -- "Who has read your Corpus" (#3886), in place of the
 * agents section's old "Recent activity" list.
 *
 * Read from the app's own append-only copy of the vault's access log
 * (``GET /vault/access-log``), so it stays while the vault sleeps: every
 * request that could return the writer's writing, newest first, twenty at a
 * time -- who, in the server's plain words; what for; how long ago; a grant's
 * reason; and quiet markers for a refusal or a request no session of theirs
 * started.
 *
 * **Checked on this device.** Each view re-hashes the chain from the head this
 * device remembers (``corpusReaders.ts``). If history it was already shown has
 * changed, a fixed notice says so -- without accusing anyone -- with a block of
 * content-free details to copy for support.
 *
 * **Read on arrival and on return, never polled.**
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';

import { whenPhrase } from './connectedAgents';
import { readCorpusReaders, readOlderCorpusReaders, type ReadersView } from './corpusReaders';
import {
  READERS_CHANGED_BODY,
  READERS_CHANGED_TITLE,
  READERS_COPY_DETAILS,
  READERS_DETAILS_COPIED,
  READERS_EMPTY,
  READERS_HEADING,
  READERS_NOT_YOU,
  READERS_REFUSED,
  READERS_SHOW_OLDER,
  READERS_UNAVAILABLE,
  READERS_VAULT_RECORD_CHANGED,
  READERS_OPERATOR_ACCESS,
  READERS_WHAT_IT_IS,
} from './corpusReadersCopy';
import { SETTINGS_CARD_LABEL_LETTER_SPACING } from './shared/settingsFormLayout';

import type { AccessLogRow } from '@/api';
import {
  BORDER_RADIUS,
  SPACING,
  accent,
  ink,
  rhythm,
  surface,
  type as typeRamp,
} from '@/design/tokens';
import { useRefetchOnFocus } from '@/hooks/useRefetchOnFocus';
import { copyToClipboard } from '@/utils/clipboard';

/** The smallest comfortable touch target, per the design system. */
const MIN_TOUCH = 44;

type ListState = { readonly kind: 'loading' } | ReadersView;

/** Read the list on mount and on every return; only the latest read settles it. */
function useCorpusReaders(): [ListState, (next: ListState) => void] {
  const [list, setList] = useState<ListState>({ kind: 'loading' });
  const latest = useRef(0);
  const read = useCallback(() => {
    latest.current += 1;
    const ticket = latest.current;
    const settle = (next: ListState): void => {
      if (ticket === latest.current) setList(next);
    };
    readCorpusReaders().then(settle, () => settle({ kind: 'unavailable' }));
  }, []);
  useEffect(() => {
    read();
    return () => {
      latest.current += 1;
    };
  }, [read]);
  useRefetchOnFocus(read);
  return [list, setList];
}

/** A small, quiet marker beside a row. */
const Marker = ({ label, testID }: { label: string; testID: string }): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  return (
    <Text style={[t.caption, styles.marker]} testID={testID} accessibilityLabel={label}>
      {label}
    </Text>
  );
};

/** One read: what for, who and when, a grant's reason, and its markers. */
const ReaderRow = ({
  row,
  index,
  now,
  last,
}: {
  row: AccessLogRow;
  index: number;
  now: number;
  last: boolean;
}): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  const when = whenPhrase(row.at, now);
  return (
    <View style={[styles.row, last && styles.lastRow]} testID={`corpus-readers-row-${index}`}>
      <View style={styles.rowText}>
        <Text style={[t.body, styles.what]}>{row.tool_label}</Text>
        <Text style={[t.caption, styles.who]}>
          {when === null ? row.who : `${row.who} · ${when}`}
        </Text>
        {row.reason_label === null ? null : (
          <Text style={[t.caption, styles.who]} testID={`corpus-readers-reason-${index}`}>
            {row.reason_label}
          </Text>
        )}
      </View>
      <View style={styles.markers}>
        {row.outcome === 'refused' ? (
          <Marker label={READERS_REFUSED} testID={`corpus-readers-refused-${index}`} />
        ) : null}
        {row.not_started_by_you ? (
          <Marker label={READERS_NOT_YOU} testID={`corpus-readers-not-you-${index}`} />
        ) : null}
      </View>
    </View>
  );
};

/** The fixed notice when history this device saw has changed, and the details to copy. */
const ChangedNotice = ({ details }: { details: string }): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  const [copied, setCopied] = useState(false);
  const copy = (): void => {
    void copyToClipboard(details).then(setCopied);
  };
  return (
    <View style={styles.notice} testID="corpus-readers-changed" accessibilityRole="alert">
      <Text style={[t.body, styles.noticeTitle]}>{READERS_CHANGED_TITLE}</Text>
      <Text style={[t.caption, styles.who]}>{READERS_CHANGED_BODY}</Text>
      <Text selectable style={[t.caption, styles.details]} testID="corpus-readers-details">
        {details}
      </Text>
      <Pressable
        onPress={copy}
        accessibilityRole="button"
        accessibilityLabel={READERS_COPY_DETAILS}
        style={styles.button}
        testID="corpus-readers-copy-details"
      >
        <Text style={[t.body, styles.buttonText]}>
          {copied ? READERS_DETAILS_COPIED : READERS_COPY_DETAILS}
        </Text>
      </Pressable>
    </View>
  );
};

/** The rows and the "Show older" button. */
const Rows = ({
  list,
  onOlder,
}: {
  list: Extract<ListState, { kind: 'loaded' }>;
  onOlder: () => void;
}): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  if (list.rows.length === 0) {
    return (
      <Text style={[t.body, styles.muted]} testID="corpus-readers-empty">
        {READERS_EMPTY}
      </Text>
    );
  }
  const now = Date.now();
  return (
    <>
      <View style={styles.list} testID="corpus-readers-list">
        {list.rows.map((row, index) => (
          <ReaderRow
            key={row.seq}
            row={row}
            index={index}
            now={now}
            last={index === list.rows.length - 1}
          />
        ))}
      </View>
      {list.nextBefore === null ? null : (
        <Pressable
          onPress={onOlder}
          accessibilityRole="button"
          accessibilityLabel={READERS_SHOW_OLDER}
          style={styles.button}
          testID="corpus-readers-older"
        >
          <Text style={[t.body, styles.buttonText]}>{READERS_SHOW_OLDER}</Text>
        </Pressable>
      )}
    </>
  );
};

/** The list, or what to say in its place. */
const Body = ({ list, onOlder }: { list: ListState; onOlder: () => void }): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  if (list.kind === 'loading') {
    return (
      <View style={styles.loading} testID="corpus-readers-loading">
        <ActivityIndicator />
      </View>
    );
  }
  if (list.kind === 'unavailable') {
    return (
      <Text style={[t.body, styles.muted]} testID="corpus-readers-unavailable">
        {READERS_UNAVAILABLE}
      </Text>
    );
  }
  return (
    <>
      {list.changedDetails === null ? null : <ChangedNotice details={list.changedDetails} />}
      {list.vaultRecordChanged ? (
        <Text style={[t.caption, styles.caption]} testID="corpus-readers-vault-record-changed">
          {READERS_VAULT_RECORD_CHANGED}
        </Text>
      ) : null}
      <Rows list={list} onOlder={onOlder} />
    </>
  );
};

/** "Who has read your Corpus": the heading, the one line, and the list. */
const CorpusReadersList = (): React.JSX.Element => {
  const t = typeRamp(useWindowDimensions().width);
  const [list, setList] = useCorpusReaders();
  const onOlder = useCallback(() => {
    if (list.kind !== 'loaded' || list.nextBefore === null) return;
    readOlderCorpusReaders(list.nextBefore).then(
      (older) =>
        setList({ ...list, rows: [...list.rows, ...older.rows], nextBefore: older.nextBefore }),
      () => undefined,
    );
  }, [list, setList]);
  return (
    <View style={styles.section} testID="corpus-readers">
      <Text style={[t.caption, styles.heading]} accessibilityRole="header">
        {READERS_HEADING}
      </Text>
      <Text style={[t.caption, styles.caption]}>{READERS_WHAT_IT_IS}</Text>
      <Text style={[t.caption, styles.caption]} testID="corpus-readers-operator-access">
        {READERS_OPERATOR_ACCESS}
      </Text>
      <Body list={list} onOlder={onOlder} />
    </View>
  );
};

const styles = StyleSheet.create({
  section: {
    marginTop: SPACING.md,
    marginBottom: SPACING.lg,
  },
  heading: {
    color: ink.muted,
    textTransform: 'uppercase',
    letterSpacing: SETTINGS_CARD_LABEL_LETTER_SPACING,
    marginBottom: SPACING.xs,
  },
  caption: {
    color: ink.soft,
    marginBottom: rhythm.blockGap,
  },
  muted: {
    color: ink.muted,
  },
  loading: {
    alignItems: 'center',
    paddingVertical: SPACING.lg,
  },
  list: {
    borderWidth: 1,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.lg,
    backgroundColor: surface.raised,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: SPACING.md,
    paddingVertical: SPACING.sm,
    paddingHorizontal: SPACING.lg,
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: surface.hairline,
  },
  // The list's own border closes the last row; a second rule would double it.
  lastRow: {
    borderBottomWidth: 0,
  },
  rowText: {
    flex: 1,
  },
  what: {
    color: ink.primary,
  },
  who: {
    color: ink.soft,
  },
  markers: {
    alignItems: 'flex-end',
    gap: SPACING.xs,
  },
  // Quiet on purpose: a marker is information, not an alarm.
  marker: {
    color: ink.muted,
    backgroundColor: surface.sunken,
    borderWidth: 1,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.sm,
    paddingHorizontal: SPACING.xs,
  },
  notice: {
    borderWidth: 1,
    borderColor: surface.hairline,
    borderRadius: BORDER_RADIUS.lg,
    backgroundColor: surface.sunken,
    padding: SPACING.lg,
    gap: SPACING.sm,
    marginBottom: rhythm.blockGap,
  },
  noticeTitle: {
    color: ink.primary,
  },
  details: {
    color: ink.soft,
  },
  button: {
    minHeight: MIN_TOUCH,
    justifyContent: 'center',
    alignSelf: 'flex-start',
    paddingHorizontal: SPACING.md,
    marginTop: SPACING.sm,
  },
  buttonText: {
    color: accent.primary,
  },
});

export default CorpusReadersList;
