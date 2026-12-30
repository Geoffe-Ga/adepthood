/**
 * A stand-in for ``useRenderedSelection`` (#3661): a suite says which passage
 * the reader has selected, with no browser to select it in. The hook's own
 * reading of a selection is pinned by ``useRenderedSelection.test.tsx``.
 */
import { act } from '@testing-library/react-native';
import { useCallback, useRef, useState } from 'react';

import type { AnchorSpan } from '../anchorSpan';

let emit: ((_span: AnchorSpan | null) => void) | null = null;

/** The reader selects ``span`` of the rendered text (or nothing). */
export function selectRendered(span: AnchorSpan | null): void {
  act(() => emit?.(span));
}

export function useRenderedSelection() {
  const [span, setSpan] = useState<AnchorSpan | null>(null);
  emit = setSpan;
  const pillRef = useRef(null);
  const clear = useCallback(() => setSpan(null), []);
  return { span, pillRef, clear };
}
