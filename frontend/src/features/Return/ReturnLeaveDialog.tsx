/**
 * ``ReturnLeaveDialog`` — the one beat before a running Return is left (#3950).
 *
 * The Settings "Return mode" switch turning off is a leave (owner decision,
 * sheet 2026-12-03-return-mode), and leaving closes the arc's weeks so far, so
 * it waits behind this confirm. It names where the arc stands, what leaving
 * ends, and what it never touches; the cancel and the scrim both keep the
 * Return going at no cost. Presentational: the caller owns the lifecycle.
 */
import React from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';

import {
  RETURN_LEAVE_BODY,
  RETURN_LEAVE_CANCEL,
  RETURN_LEAVE_CANCEL_A11Y,
  RETURN_LEAVE_CONFIRM,
  RETURN_LEAVE_CONFIRM_A11Y,
  RETURN_LEAVE_GUARANTEE,
  RETURN_LEAVE_HEADING,
  RETURN_LEAVE_SCRIM_A11Y,
} from './returnModeCopy';

import {
  BORDER_RADIUS,
  colors,
  editorialType,
  journalLayout,
  spacing,
  touchTarget,
} from '@/design/tokens';
import JournalModalShell from '@/features/Journal/JournalModalShell';

export interface ReturnLeaveDialogProps {
  visible: boolean;
  /** Where the running arc stands, e.g. "Week 2 · Someone who has held you". */
  weekLine: string | null;
  /** A leave is on its way: the confirm holds so a second press sends nothing. */
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

function ReturnLeaveDialog({
  visible,
  weekLine,
  pending,
  onConfirm,
  onCancel,
}: ReturnLeaveDialogProps): React.JSX.Element {
  return (
    <JournalModalShell
      visible={visible}
      onDismiss={onCancel}
      scrimTestID="return-leave-confirm-scrim"
      scrimLabel={RETURN_LEAVE_SCRIM_A11Y}
      modalTestID="return-leave-confirm"
      cardTestID="return-leave-confirm-card"
      cardStyle={styles.measure}
    >
      <Text style={styles.title} accessibilityRole="header">
        {RETURN_LEAVE_HEADING}
      </Text>
      {weekLine === null ? null : (
        <Text style={styles.place} testID="return-leave-confirm-place">
          {weekLine}
        </Text>
      )}
      <Text style={styles.body}>{RETURN_LEAVE_BODY}</Text>
      <Text style={styles.body}>{RETURN_LEAVE_GUARANTEE}</Text>
      <TouchableOpacity
        style={[styles.confirm, pending && styles.held]}
        onPress={onConfirm}
        disabled={pending}
        accessibilityRole="button"
        accessibilityLabel={RETURN_LEAVE_CONFIRM_A11Y}
        accessibilityState={{ disabled: pending }}
        testID="return-leave-confirm-accept"
      >
        <Text style={styles.confirmLabel}>{RETURN_LEAVE_CONFIRM}</Text>
      </TouchableOpacity>
      <TouchableOpacity
        style={styles.cancel}
        onPress={onCancel}
        accessibilityRole="button"
        accessibilityLabel={RETURN_LEAVE_CANCEL_A11Y}
        testID="return-leave-confirm-cancel"
      >
        <Text style={styles.cancelLabel}>{RETURN_LEAVE_CANCEL}</Text>
      </TouchableOpacity>
    </JournalModalShell>
  );
}

/** A held confirm reads as resting, not gone. */
const HELD_OPACITY = 0.6;

const styles = StyleSheet.create({
  // Hold the card to the journal's reading measure on wide web (#3950), so the
  // weeks and the guarantee read as lines rather than a banner.
  measure: {
    width: '100%',
    maxWidth: journalLayout.pageMaxWidth,
    alignSelf: 'center',
  },
  title: {
    ...editorialType.title,
    color: colors.paper.ink,
  },
  place: {
    ...editorialType.note,
    color: colors.paper.ink,
    paddingTop: spacing(0.5),
  },
  body: {
    ...editorialType.note,
    color: colors.paper.inkSoft,
    paddingVertical: spacing(1),
  },
  // Leaving is a plain choice, not an alarm: the same quiet ink as any other
  // confirm in the journal, never a warning red.
  confirm: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    justifyContent: 'center',
    alignItems: 'center',
    borderRadius: BORDER_RADIUS.md,
    backgroundColor: colors.paper.ink,
    marginTop: spacing(1),
  },
  held: {
    opacity: HELD_OPACITY,
  },
  confirmLabel: {
    ...editorialType.action,
    color: colors.paper.background,
  },
  cancel: {
    minHeight: touchTarget.minimum,
    minWidth: touchTarget.minimum,
    justifyContent: 'center',
    alignItems: 'center',
    marginTop: spacing(0.5),
  },
  cancelLabel: {
    ...editorialType.action,
    color: colors.paper.inkSoft,
    fontWeight: '400',
  },
});

export default ReturnLeaveDialog;
