/**
 * ``CareSupportNote`` — the human + professional support surface shown when a
 * resonance pass screens an entry as carrying an acute-distress signal
 * (NORTH-STAR §10). It *accompanies* the reflection — it never replaces it — so a
 * distressed person is pointed at people (988, Crisis Text Line, someone they
 * trust) and clinical care rather than left alone with AI-generated text.
 *
 * Deliberately NOT a chatbot: there is no avatar, no sender, no reply, no Send.
 * It is a warm, non-shaming card — a short header-role title, the first crisis
 * line, the message as body text, then the rest of the resources in server order
 * (#2862). The first crisis line leads the message so that it is in view without
 * scrolling on a phone at 200% text, where the message alone fills the card
 * (#3480). The copy stays true in that order: the people "below" the message are
 * the remaining resources.
 *
 * The X in the corner removes the whole card, but never the way back to help:
 * one "Support options" line stays in its place and restores the card in a tap,
 * and Settings → Support & care carries the same resources permanently. The
 * dismissal is held in memory only, keyed by the care object's identity, so it
 * is never persisted and a fresh distress signal always re-surfaces the card.
 *
 * The X unmounts itself, so focus is handed on rather than dropped: to the
 * reopen line when the card hides, and back to the card's heading when it
 * returns. A screen reader speaks the reopen line's label as it lands, which is
 * the announcement that the note was hidden and where help went. A fresh signal
 * re-shows the card without stealing focus. Presentational, reduced-motion-safe, tokens only.
 */
import React, { useEffect, useRef, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';

import { reflectionCardStyles } from './noteCards';
import ReflectionDismiss from './ReflectionDismiss';

import type { CareResponse } from '@/api';
import CareResourceCard from '@/components/care/CareResourceCard';
import { SPACING, editorialType } from '@/design/tokens';
import { moveAccessibilityFocus } from '@/utils/accessibilityFocus';

const CLOSE_A11Y = 'Hide the support note';
const REOPEN_LABEL = 'Support options';
const REOPEN_A11Y = 'Show the support options again';

export interface CareSupportNoteProps {
  /** The care surface from the latest resonance pass; ``null`` hides everything. */
  care: CareResponse | null;
  /**
   * Seat the card flush with its container instead of insetting it from the page
   * edge: set where the note sits inside another card that already supplies the
   * gutter, such as the letter card a vault's care escalation answers (#3380).
   */
  flush?: boolean;
}

/** Where focus goes after the next expand/collapse, set only by the user's own press. */
type FocusHandoff = 'reopen' | 'card' | null;

/** The dismissed state: one chrome-free line that restores the whole card. */
function ReopenLine({
  onPress,
  reopenRef,
  flush,
}: {
  onPress: () => void;
  reopenRef: React.Ref<View>;
  flush: boolean;
}): React.JSX.Element {
  return (
    <View style={[styles.reopenLine, flush && styles.flush]}>
      <ReflectionDismiss
        ref={reopenRef}
        variant="reopen"
        label={REOPEN_LABEL}
        accessibilityLabel={REOPEN_A11Y}
        testID="care-reopen"
        onPress={onPress}
        textStyle={styles.reopenText}
      />
    </View>
  );
}

/**
 * The card: title, the first resource, the message, the other resources in
 * server order, then the X. The X
 * is last in the tree so a screen reader meets the help before the way to hide
 * it; it is drawn in the top-right corner by absolute placement.
 */
function CareCard({
  care,
  onClose,
  cardRef,
  headingRef,
  flush,
}: {
  care: CareResponse;
  onClose: () => void;
  cardRef: React.Ref<View>;
  headingRef: React.Ref<Text>;
  flush: boolean;
}): React.JSX.Element {
  const [first, ...rest] = care.resources;
  return (
    // tabIndex -1: the web can focus the card on reopen without it becoming a tab stop.
    <View
      ref={cardRef}
      style={[reflectionCardStyles.root, flush && styles.flush]}
      testID="care-support-card"
      tabIndex={-1}
    >
      <Text ref={headingRef} style={reflectionCardStyles.heading} accessibilityRole="header">
        {care.title}
      </Text>
      {first === undefined ? null : <CareResourceCard resource={first} compact />}
      <Text style={[reflectionCardStyles.careBody, styles.message]}>{care.message}</Text>
      {rest.map((resource) => (
        <CareResourceCard key={resource.kind} resource={resource} compact />
      ))}
      <ReflectionDismiss
        variant="close"
        accessibilityLabel={CLOSE_A11Y}
        testID="care-dismiss"
        onPress={onClose}
      />
    </View>
  );
}

function CareSupportNote({ care, flush = false }: CareSupportNoteProps): React.JSX.Element | null {
  // Reference-identity collapse: a fresh care object never matches the pinned one, so a new crisis signal always re-surfaces the card.
  const [collapsedFor, setCollapsedFor] = useState<CareResponse | null>(null);
  const expanded = care != null && collapsedFor !== care;
  const reopenRef = useRef<View>(null);
  const cardRef = useRef<View>(null);
  const headingRef = useRef<Text>(null);
  const pendingFocus = useRef<FocusHandoff>(null);
  useEffect(() => {
    const next = pendingFocus.current;
    pendingFocus.current = null;
    if (next === 'reopen') moveAccessibilityFocus(reopenRef.current);
    if (next === 'card') moveAccessibilityFocus(headingRef.current, cardRef.current);
  }, [expanded]);
  if (care == null) return null;
  const close = (): void => {
    pendingFocus.current = 'reopen';
    setCollapsedFor(care);
  };
  const reopen = (): void => {
    pendingFocus.current = 'card';
    setCollapsedFor(null);
  };
  return (
    <View testID="care-support">
      {expanded ? (
        <CareCard
          care={care}
          onClose={close}
          cardRef={cardRef}
          headingRef={headingRef}
          flush={flush}
        />
      ) : (
        <ReopenLine onPress={reopen} reopenRef={reopenRef} flush={flush} />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  message: {
    marginTop: SPACING.sm,
  },
  reopenLine: {
    marginHorizontal: SPACING.lg,
  },
  reopenText: {
    ...editorialType.action,
  },
  flush: {
    margin: 0,
    marginHorizontal: 0,
  },
});

export default CareSupportNote;
