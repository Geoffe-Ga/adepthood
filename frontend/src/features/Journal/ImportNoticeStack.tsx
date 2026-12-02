/**
 * ``ImportNoticeStack`` (#3878) -- the notices finished upload runs left for
 * the writer, in Prompts, in one card.
 *
 * A large import takes the Corpus until tomorrow, and the app tells the writer
 * they can close it. When the run ends the server leaves one notice; this
 * shows every one waiting: what the Corpus did with how many documents sent on
 * which day, a way to the Corpus dashboard, and a one-tap set-aside of what
 * is shown. A fact,
 * never a task: no count, no colour of alarm, nothing that presses (NORTH-STAR
 * section 6). Self-contained like ``VoiceReadinessBand``: it reads its own
 * notices and renders nothing while there are none.
 */
import { useNavigation } from '@react-navigation/native';
import type { NativeStackNavigationProp } from '@react-navigation/native-stack';
import React from 'react';
import { StyleSheet, Text, TouchableOpacity, View } from 'react-native';

import { useReportNotificationPresence } from './notificationPresence';
import ReflectionDismiss, { closeCornerReserve } from './ReflectionDismiss';
import { useImportNotices } from './useImportNotices';

import type { BulkImportNotice } from '@/api';
import {
  BORDER_RADIUS,
  SPACING,
  accent,
  editorialType,
  ink,
  spacing,
  surface,
  surfaceShadow,
  touchTarget,
} from '@/design/tokens';
import {
  IMPORT_NOTICE_HEADING,
  IMPORT_NOTICE_OPEN_LABEL,
  importNoticeDateLabel,
  importNoticeLine,
} from '@/features/Seed/seedCopy';
import type { RootStackParamList } from '@/navigation/RootStack';

/** The card's warm left rule, matching the shelf's other bands, in dp. */
const ACCENT_BAR_WIDTH = 3;

/** The card's inner padding. */
const CARD_PADDING = SPACING.lg;

/** Room the open area keeps clear of the corner X, so the two never overlap. */
const CLOSE_CORNER_RESERVE = closeCornerReserve(CARD_PADDING);

/** The set-aside's accessible name; the X itself carries no word. */
const DISMISS_A11Y = 'Set these notes about your imports aside';

type NoticeNavigation = NativeStackNavigationProp<RootStackParamList>;

/** One notice's sentence. */
function noticeLine(notice: BulkImportNotice): string {
  return importNoticeLine(notice.outcome, notice.landed, importNoticeDateLabel(notice.sent_at));
}

/**
 * Every waiting notice in one card: a sentence each, the way to the Corpus
 * dashboard, and one corner X that sets aside exactly what is shown. One card
 * rather than one per run, because the dismissal names no run (#3878).
 */
function ImportNoticeStack({ refreshKey = 0 }: { refreshKey?: number }): React.JSX.Element | null {
  const navigation = useNavigation<NoticeNavigation>();
  const { notices, dismiss } = useImportNotices(refreshKey);
  useReportNotificationPresence('corpus', notices.length > 0, notices.length);
  if (notices.length === 0) return null;
  const lines = notices.map(noticeLine);
  return (
    <View style={styles.card} testID="import-notice-stack">
      <TouchableOpacity
        style={styles.openArea}
        onPress={() => navigation.navigate('VaultDashboard')}
        accessibilityRole="button"
        accessibilityLabel={`${lines.join(' ')} ${IMPORT_NOTICE_OPEN_LABEL}`}
        testID="import-notice-open"
      >
        <Text style={styles.label}>{IMPORT_NOTICE_HEADING}</Text>
        {notices.map((notice, index) => (
          <Text
            key={notice.batch_id}
            style={styles.body}
            testID={`import-notice-${notice.batch_id}`}
          >
            {lines[index]}
          </Text>
        ))}
        <Text style={styles.cta}>{IMPORT_NOTICE_OPEN_LABEL}</Text>
      </TouchableOpacity>
      <ReflectionDismiss
        variant="close"
        accessibilityLabel={DISMISS_A11Y}
        testID="import-notice-dismiss"
        onPress={dismiss}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  card: {
    marginTop: SPACING.lg,
    padding: CARD_PADDING,
    borderRadius: BORDER_RADIUS.md,
    // The same raised sheet and warm rule as the shelf's other bands, so this
    // reads as one of a matched set rather than an alert.
    backgroundColor: surface.raised,
    borderLeftWidth: ACCENT_BAR_WIDTH,
    borderLeftColor: accent.primary,
    ...surfaceShadow.card,
  },
  openArea: {
    minHeight: touchTarget.minimum,
    // A margin, not a padding, so this pressable's hit area ends where the X
    // begins (#2860).
    marginRight: CLOSE_CORNER_RESERVE,
  },
  label: {
    ...editorialType.caption,
    color: ink.muted,
  },
  body: {
    ...editorialType.note,
    color: ink.soft,
    paddingTop: spacing(0.5),
  },
  cta: {
    ...editorialType.action,
    color: accent.primary,
    paddingTop: spacing(1),
  },
});

export default ImportNoticeStack;
