/**
 * ``ChapterHighlightPromote`` -- highlight words of the chapter itself, and the
 * Promote pill comes to them (#3661).
 *
 * Web only: the chapter's own words are read back to its Markdown by the places
 * its parser left on them (``chapterSourceMarks``). The pill is the one the
 * selection field raises, with Write a note beside Promote, and so are the
 * first-time note and the notice, so a reader who highlights and a reader who
 * presses Select a passage meet the same thing. The field stays the keyboard's
 * and the screen reader's way, and the only one on iOS and Android.
 */
import React, { useCallback, useEffect, useMemo, useState, type RefObject } from 'react';
import type { View } from 'react-native';

import type { AnchorSpan } from '../Journal/anchorSpan';
import RenderedSelectionPromote, {
  type HighlightAction,
} from '../Journal/RenderedSelectionPromote';
import { chapterSourceSpan, type RenderedSpanMapper } from '../Journal/renderedSourceSpan';
import { useRenderedSelection } from '../Journal/useRenderedSelection';

import ChapterPromoteExplainer from './ChapterPromoteExplainer';
import ChapterPromotionNotice from './ChapterPromotionNotice';
import { useChapterPromotion } from './useChapterPromotion';

export interface ChapterHighlightPromoteProps {
  contentId: number;
  /** ``body_markdown`` as served, which a promote's offsets index. */
  served: string;
  /** The Markdown shown, which a highlight's offsets index. */
  markdown: string;
  title: string;
  /** The element the chapter is drawn in. */
  textRef: RefObject<View | null>;
  /** The pill's two actions, named as they are over the selection field. */
  naming: Record<'promote' | 'note', Pick<HighlightAction, 'label' | 'accessibilityLabel'>>;
  onWriteNote: (_span: AnchorSpan) => void;
  /** Told whether the pill is up, so whatever else sits at the reader's foot can step aside. */
  onHighlightChange: (_highlighted: boolean) => void;
}

function ChapterHighlightPromote({
  contentId,
  served,
  markdown,
  title,
  textRef,
  naming,
  onWriteNote,
  onHighlightChange,
}: ChapterHighlightPromoteProps): React.JSX.Element {
  const toSourceSpan = useCallback<RenderedSpanMapper>(
    (root, range) => chapterSourceSpan(markdown, root, range),
    [markdown],
  );
  const selection = useRenderedSelection(textRef, toSourceSpan);
  // The highlight is let go as the pill is pressed, and the first-time note is
  // answered after that, so the pressed passage is kept for it.
  const [pressed, setPressed] = useState<AnchorSpan | null>(null);
  const promotion = useChapterPromotion(contentId, served, title, selection.span ?? pressed);
  const { onPromote } = promotion;
  const promote = useCallback(
    (span: AnchorSpan) => {
      setPressed(span);
      void onPromote();
    },
    [onPromote],
  );
  const note = useMemo(() => ({ ...naming.note, onPress: onWriteNote }), [naming, onWriteNote]);

  const highlighted = selection.span !== null;
  useEffect(() => {
    onHighlightChange(highlighted);
    return () => onHighlightChange(false);
  }, [highlighted, onHighlightChange]);

  return (
    <>
      <RenderedSelectionPromote
        selection={selection}
        onPromote={promote}
        {...naming.promote}
        secondaryAction={note}
        busy={promotion.busy}
      />
      <ChapterPromotionNotice feedback={promotion.feedback} lifted={highlighted} />
      <ChapterPromoteExplainer explainer={promotion.explainer} />
    </>
  );
}

export default ChapterHighlightPromote;
