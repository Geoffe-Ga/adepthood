/**
 * The two ways into a promote, behind the one first-time note (#3661).
 *
 * "Promote a quote" asks for a passage first; words highlighted on the page are
 * a passage already. Both stop at the same note (``usePromoteExplainer``), so a
 * reader meets it once however they came, and what follows it is whichever they
 * asked for: the selection field, or the promote of the words they chose.
 */
import { useCallback, useMemo, useRef, useState } from 'react';

import type { AnchorSpan } from './anchorSpan';
import { usePromoteExplainer, type PromoteExplainerGate } from './usePromoteExplainer';

/** The note, knowing whether the passage is already chosen (its go-ahead says which). */
export interface PromoteGate extends PromoteExplainerGate {
  passageChosen: boolean;
  /** Promote words already chosen on the page, through the note when it is due. */
  promotePassage: (_span: AnchorSpan) => void;
}

export function usePromoteGate(
  startSelecting: () => void,
  promote: (_start: number, _end: number) => Promise<void>,
): PromoteGate {
  const [passageChosen, setPassageChosen] = useState(false);
  // Read when the note is answered, not when it was opened.
  const chosenRef = useRef<AnchorSpan | null>(null);

  const proceed = useCallback(() => {
    const chosen = chosenRef.current;
    if (chosen === null) startSelecting();
    // Settles rather than rejects: a failure becomes the surface's own hint.
    else void promote(chosen.start, chosen.end);
  }, [startSelecting, promote]);
  const explainer = usePromoteExplainer(proceed);

  const { onPress: open } = explainer;
  const enter = useCallback(
    (chosen: AnchorSpan | null) => {
      chosenRef.current = chosen;
      setPassageChosen(chosen !== null);
      open();
    },
    [open],
  );
  const onPress = useCallback(() => enter(null), [enter]);

  return useMemo(
    () => ({ ...explainer, onPress, passageChosen, promotePassage: enter }),
    [explainer, onPress, passageChosen, enter],
  );
}
