/**
 * ``ReturnChoiceDialog`` — the one quiet beat before a Return choice that moves
 * something: leaving a running arc (#3950), or beginning again at Beige once it
 * is finished (#3952).
 *
 * It names where things stand, what the choice does and what it never touches.
 * The cancel and the scrim both decline at no cost, and the confirm holds while
 * the choice is on its way so a second press sends nothing. Presentational: the
 * caller owns the lifecycle and the copy.
 */
import React from 'react';
import { StyleSheet, Text, TouchableOpacity } from 'react-native';

import {
  BORDER_RADIUS,
  colors,
  editorialType,
  journalLayout,
  spacing,
  touchTarget,
} from '@/design/tokens';
import JournalModalShell from '@/features/Journal/JournalModalShell';

/** Every word the dialog shows or speaks. */
export interface ReturnChoiceCopy {
  heading: string;
  body: string;
  guarantee: string;
  confirm: string;
  confirmA11y: string;
  cancel: string;
  cancelA11y: string;
  scrimA11y: string;
}

export interface ReturnChoiceDialogProps {
  visible: boolean;
  copy: ReturnChoiceCopy;
  /** The testID stem: ``<id>``, ``<id>-card``, ``<id>-accept`` and so on. */
  testID: string;
  /** Where things stand, e.g. "Week 2 · Someone who has held you"; null hides it. */
  place?: string | null;
  /** Shown under the guarantee when the last attempt failed; null hides it. */
  error?: string | null;
  /** The choice is on its way: the confirm holds so a second press sends nothing. */
  pending: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}

/** The confirm, held while the choice is on its way, and the cost-free cancel. */
function ChoiceActions({
  copy,
  testID,
  pending,
  onConfirm,
  onCancel,
}: Pick<
  ReturnChoiceDialogProps,
  'copy' | 'testID' | 'pending' | 'onConfirm' | 'onCancel'
>): React.JSX.Element {
  return (
    <>
      <TouchableOpacity
        style={[styles.confirm, pending && styles.held]}
        onPress={onConfirm}
        disabled={pending}
        accessibilityRole="button"
        accessibilityLabel={copy.confirmA11y}
        accessibilityState={{ disabled: pending }}
        testID={`${testID}-accept`}
      >
        <Text style={styles.confirmLabel}>{copy.confirm}</Text>
      </TouchableOpacity>
      <TouchableOpacity
        style={styles.cancel}
        onPress={onCancel}
        accessibilityRole="button"
        accessibilityLabel={copy.cancelA11y}
        testID={`${testID}-cancel`}
      >
        <Text style={styles.cancelLabel}>{copy.cancel}</Text>
      </TouchableOpacity>
    </>
  );
}

function ReturnChoiceDialog({
  visible,
  copy,
  testID,
  place = null,
  error = null,
  pending,
  onConfirm,
  onCancel,
}: ReturnChoiceDialogProps): React.JSX.Element {
  return (
    <JournalModalShell
      visible={visible}
      onDismiss={onCancel}
      scrimTestID={`${testID}-scrim`}
      scrimLabel={copy.scrimA11y}
      modalTestID={testID}
      cardTestID={`${testID}-card`}
      cardStyle={styles.measure}
    >
      <Text style={styles.title} accessibilityRole="header">
        {copy.heading}
      </Text>
      {place === null ? null : (
        <Text style={styles.place} testID={`${testID}-place`}>
          {place}
        </Text>
      )}
      <Text style={styles.body}>{copy.body}</Text>
      <Text style={styles.body}>{copy.guarantee}</Text>
      {error === null ? null : (
        <Text style={styles.error} accessibilityLiveRegion="polite" testID={`${testID}-error`}>
          {error}
        </Text>
      )}
      <ChoiceActions
        copy={copy}
        testID={testID}
        pending={pending}
        onConfirm={onConfirm}
        onCancel={onCancel}
      />
    </JournalModalShell>
  );
}

/** A held confirm reads as resting, not gone. */
const HELD_OPACITY = 0.6;

const styles = StyleSheet.create({
  // Hold the card to the journal's reading measure on wide web (#3950), so the
  // place line and the guarantee read as lines rather than a banner.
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
  error: {
    ...editorialType.note,
    color: colors.paper.ink,
    paddingBottom: spacing(0.5),
  },
  // A Return choice is a plain choice, not an alarm: the same quiet ink as any
  // other confirm in the journal, never a warning red.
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

export default ReturnChoiceDialog;
