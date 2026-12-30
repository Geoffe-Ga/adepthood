/**
 * ``LetterPassage`` -- a Resonance Letter, and a way to lift a sentence out of
 * it (#3660).
 *
 * The letter reads as it always has. Beneath it, a quiet "Promote a quote"
 * opens the same gesture a journal page uses: the letter's text gives way to
 * ``QuoteSelectionSurface`` over the very same words, the floating Promote pill
 * comes to whatever passage the reader chooses, and the letter returns with
 * the shared notice under it. Whatever card the letter sits in -- the essay
 * modal over a page, or the Reflections shelf's letter -- stays open
 * throughout, so the first promote's one-time explainer is set in the card in
 * place of the letter rather than over it as a second dialog.
 *
 * On the web the reader need not leave the letter at all (#3661): highlighting
 * its words raises the same pill, and the promote is this same one.
 *
 * The host renders this only for a real letter: never for the priced offer, a
 * letter still being written, an error, or the care surface a vault can send
 * instead. Only offsets go up (``promotions.createForLetter``); the server
 * slices the words from the letter it holds. Nothing is read when the letter
 * opens: the shelf promises a letter opens with no request at all, so the
 * passages already promoted from it are not drawn.
 */
import React, { useCallback, useRef, useState, type ReactNode } from 'react';
import {
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
  type StyleProp,
  type TextStyle,
  type ViewStyle,
} from 'react-native';

import { PromoteExplainerPanel } from './PromoteExplainerDialog';
import PromotionFeedback, { hasPromotionFeedback } from './PromotionFeedback';
import QuoteSelectionSurface, { type CodePointSpan } from './QuoteSelectionSurface';
import { pinnedFooterStyle } from './readingSurfaceStyles';
import RenderedSelectionPromote from './RenderedSelectionPromote';
import { letterSourceSpan, sourceStartProps, type RenderedSpanMapper } from './renderedSourceSpan';
import { usePromoteGate, type PromoteGate } from './usePromoteGate';
import { usePromotions, type UsePromotionsResult } from './usePromotions';
import { useRenderedSelection } from './useRenderedSelection';

import { decorativeHidden } from '@/components/a11yHidden';
import { accent, colors, spacing, touchTarget, editorialType } from '@/design/tokens';

/** The link under the letter, and what a screen reader calls it. */
export const LETTER_PROMOTE_LABEL = 'Promote a quote';
export const LETTER_PROMOTE_A11Y = 'Promote a quote from this letter';
const PROMOTE_LABEL = 'Promote';
const PROMOTE_A11Y = 'Promote this passage';

/** Prefix of the selection surface's testIDs inside a letter. */
const LETTER_SELECT_TEST_ID = 'letter-quote-select';

/**
 * Out of sight and out of the tab order, its room kept. ``visibility`` is CSS
 * that react-native-web passes through and ``ViewStyle`` lacks; nothing yields
 * on native, where no words can be highlighted.
 */
const YIELDING_STYLE = Object.freeze({ visibility: 'hidden' }) as ViewStyle;

export interface LetterPassageProps {
  /** The margin note the letter belongs to: the id its promote route is keyed by. */
  marginaliaId: number;
  /** The letter itself: a real, non-empty essay. */
  essay: string;
  /** The letter text's style, as its card sets it. */
  textStyle?: StyleProp<TextStyle>;
  /** The letter text's testID, as its card has always named it. */
  textTestID: string;
  /** Shown under the letter while it is being read (its source line). */
  children?: ReactNode;
}

/** The letter's promote gesture: whether it is selecting, and what each control does. */
function useLetterPromotion(marginaliaId: number) {
  const promotion = usePromotions({ target: { kind: 'letter', marginaliaId }, hydrate: false });
  const [selecting, setSelecting] = useState(false);
  const spanRef = useRef<CodePointSpan>({ start: 0, end: 0 });
  const startSelecting = useCallback(() => {
    spanRef.current = { start: 0, end: 0 };
    setSelecting(true);
  }, []);
  const onSelectionChange = useCallback((span: CodePointSpan) => {
    spanRef.current = span;
  }, []);
  const cancel = useCallback(() => setSelecting(false), []);
  const { promote } = promotion;
  const gate = usePromoteGate(startSelecting, promote);
  // Back to the letter first, as a journal page does: the notice -- or the
  // failure and its retry -- is read beneath the letter, not over the field.
  // The surface lights its pill only for a non-empty passage.
  const confirm = useCallback(async (): Promise<void> => {
    const { start, end } = spanRef.current;
    setSelecting(false);
    await promote(start, end);
  }, [promote]);
  return { promotion, selecting, gate, onSelectionChange, cancel, confirm };
}

function LetterPassage(props: LetterPassageProps): React.JSX.Element {
  const { marginaliaId, essay } = props;
  const { promotion, selecting, gate, onSelectionChange, cancel, confirm } =
    useLetterPromotion(marginaliaId);

  if (gate.visible) {
    return (
      <PromoteExplainerPanel
        sourceKind="letter"
        passageChosen={gate.passageChosen}
        dontShowAgain={gate.dontShowAgain}
        onToggleDontShowAgain={gate.onToggleDontShowAgain}
        onContinue={gate.onContinue}
        onCancel={gate.onCancel}
      />
    );
  }
  if (selecting) {
    return (
      <QuoteSelectionSurface
        body={essay}
        testID={LETTER_SELECT_TEST_ID}
        confirmLabel={PROMOTE_LABEL}
        confirmAccessibilityLabel={PROMOTE_A11Y}
        onSelectionChange={onSelectionChange}
        onConfirm={confirm}
        onCancel={cancel}
      />
    );
  }
  return <LetterReading {...props} promotion={promotion} gate={gate} />;
}

/**
 * The letter being read, with both ways to promote from it and what a promote
 * says. A card is short, and a pill floating at the page's height would lie
 * over the letter's last lines; so here it rises in the foot of the card, where
 * the link and the notice stand, and they give way to it while words are
 * highlighted. They keep their room, so the letter never moves under the pointer.
 */
function LetterReading({
  essay,
  textStyle,
  textTestID,
  children,
  promotion,
  gate,
}: LetterPassageProps & { promotion: UsePromotionsResult; gate: PromoteGate }): React.JSX.Element {
  const textRef = useRef<Text>(null);
  const toSourceSpan = useCallback<RenderedSpanMapper>(
    (root, range) => letterSourceSpan(essay, root, range),
    [essay],
  );
  const selection = useRenderedSelection(textRef, toSourceSpan);
  const highlighted = selection.span !== null;
  return (
    <>
      <Text ref={textRef} style={textStyle} testID={textTestID} {...sourceStartProps(0)}>
        {essay}
      </Text>
      {children}
      <PromoteQuoteLink onPress={gate.onPress} yielding={highlighted} />
      <LetterFeedback promotion={promotion} yielding={highlighted} />
      <RenderedSelectionPromote
        selection={selection}
        onPromote={gate.promotePassage}
        busy={promotion.promoting}
        label={PROMOTE_LABEL}
        accessibilityLabel={PROMOTE_A11Y}
        resting
      />
    </>
  );
}

/**
 * What the promote says, under the letter. A letter can run past its card, and
 * the reader comes back to the place they quoted from, so on the web the line
 * holds to the foot of the card until its own place scrolls into view -- the
 * notice, or a failure's Try again, is never left below the fold.
 */
function LetterFeedback({
  promotion,
  yielding,
}: {
  promotion: UsePromotionsResult;
  /** Unseen, its room kept, while the pill stands in its place. */
  yielding: boolean;
}): React.JSX.Element | null {
  const { promoting, hint, promoted, retryPromote } = promotion;
  const feedback = { promoting, hint, promoted, retryPromote };
  if (!hasPromotionFeedback(feedback)) return null;
  return (
    <View
      style={[styles.feedback, pinnedFooterStyle, yielding && YIELDING_STYLE]}
      testID="letter-promotion-feedback"
      {...decorativeHidden(yielding)}
    >
      <PromotionFeedback {...feedback} />
    </View>
  );
}

/** The quiet link under the letter that opens the gesture. */
function PromoteQuoteLink({
  onPress,
  yielding,
}: {
  onPress: () => void;
  yielding: boolean;
}): React.JSX.Element {
  return (
    <TouchableOpacity
      style={[styles.promoteLink, yielding && YIELDING_STYLE]}
      onPress={onPress}
      accessibilityRole="button"
      accessibilityLabel={LETTER_PROMOTE_A11Y}
      testID="letter-promote-open"
      {...decorativeHidden(yielding)}
    >
      <Text style={styles.promoteLinkText}>{LETTER_PROMOTE_LABEL}</Text>
    </TouchableOpacity>
  );
}

const styles = StyleSheet.create({
  /** Quiet: the action face in the accent, a full touch target, no box of its own. */
  promoteLink: {
    alignSelf: 'flex-start',
    minHeight: touchTarget.minimum,
    justifyContent: 'center',
    marginTop: spacing(1),
  },
  /** An opaque plate, so the letter reads cleanly behind a pinned line. */
  feedback: {
    backgroundColor: colors.paper.background,
    paddingBottom: spacing(1),
  },
  promoteLinkText: {
    ...editorialType.action,
    color: accent.primary,
  },
});

export default LetterPassage;
