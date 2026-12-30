import { useCallback, useRef } from 'react';

/**
 * Keeps the end of a star hold from also pressing the tile underneath.
 *
 * A committed walk-back redraws the bar to a new scale, which can move the star
 * out from under a pointer that is still down. The browser then sends the click
 * to whatever the press and the release have in common -- the tile -- and
 * letting go of a star opened the goal modal (#3119). Only a mouse does this:
 * a held touch makes no click.
 */
export interface StarHoldPress {
  /** The tile's press, dropped once when it is only the end of a star hold. */
  onPress: (() => void) | undefined;
  /** A star's long press has begun. */
  hold: () => void;
  /** The star was let go; its stray click, if any, arrives before this settles. */
  release: () => void;
  /** A new press starts on the tile itself, so nothing is left to drop. */
  forget: () => void;
}

export const useStarHoldPress = (onPress: (() => void) | undefined): StarHoldPress => {
  const held = useRef(false);

  const forget = useCallback(() => {
    held.current = false;
  }, []);
  const hold = useCallback(() => {
    held.current = true;
  }, []);
  // The click follows the pointer-up in the same task, so the next task is the
  // first moment at which a press can only be a new one.
  const release = useCallback(() => {
    if (held.current) setTimeout(forget, 0);
  }, [forget]);

  const guarded = (): void => {
    if (held.current) {
      forget();
      return;
    }
    onPress?.();
  };

  return { onPress: onPress && guarded, hold, release, forget };
};
