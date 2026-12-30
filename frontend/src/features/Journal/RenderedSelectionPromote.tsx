/**
 * ``RenderedSelectionPromote`` -- highlight words on the page, and the Promote
 * pill comes to them (#3661).
 *
 * Web only. A reader at a laptop drags across a sentence they are reading, on a
 * journal page or in a letter, and the same floating pill the selection field
 * raises (``FloatingPromoteButton``, #3134) rises, with the same X. The field
 * stays the keyboard's and the screen reader's way, and the only one on iOS and
 * Android, where this draws nothing.
 *
 * It holds no promote of its own: the chosen span goes to the host, whose
 * first-time note, notice and retry are the ones it already has. The host
 * watches its text (``useRenderedSelection``) and draws this after everything
 * else in the reading column -- the dock is sticky within its parent -- and only
 * while the text itself is on screen, so it and the field's own pill are never
 * up together.
 */
import React, { useCallback, useMemo } from 'react';
import { Platform, View } from 'react-native';

import type { AnchorSpan } from './anchorSpan';
import FloatingPromoteButton, {
  type FloatingPromoteButtonProps,
  type FloatingSecondaryAction,
} from './FloatingPromoteButton';
import { floatingDockStyle } from './readingSurfaceStyles';
import type { RenderedSelection } from './useRenderedSelection';

export interface RenderedSelectionPromoteProps extends Pick<
  FloatingPromoteButtonProps,
  'label' | 'accessibilityLabel' | 'resting' | 'busy'
> {
  /** What is highlighted in the host's text. */
  selection: RenderedSelection;
  onPromote: (_span: AnchorSpan) => void;
  /** Another thing the highlighted words can become (a chapter's Write a note). */
  secondaryAction?: HighlightAction;
}

/** The pill's quieter action, handed the highlighted words. */
export interface HighlightAction extends Omit<FloatingSecondaryAction, 'onPress'> {
  onPress: (_span: AnchorSpan) => void;
}

function RenderedSelectionPromote({
  selection,
  onPromote,
  secondaryAction,
  ...pill
}: RenderedSelectionPromoteProps): React.JSX.Element | null {
  const { span, pillRef, clear } = selection;
  const take = useCallback(
    (use: (_span: AnchorSpan) => void) => {
      if (span === null) return;
      clear();
      use(span);
    },
    [span, clear],
  );
  const promote = useCallback(() => take(onPromote), [take, onPromote]);
  const secondary = useMemo(
    () => secondaryAction && { ...secondaryAction, onPress: () => take(secondaryAction.onPress) },
    [secondaryAction, take],
  );
  if (Platform.OS !== 'web') return null;
  return (
    <View
      ref={pillRef}
      style={floatingDockStyle}
      pointerEvents="box-none"
      testID="rendered-promote-dock"
    >
      <FloatingPromoteButton
        {...pill}
        visible={span !== null}
        onPress={promote}
        secondaryAction={secondary}
        onCancel={clear}
      />
    </View>
  );
}

export default RenderedSelectionPromote;
