import { useFocusEffect } from '@react-navigation/native';
import { useCallback, useRef, useState } from 'react';

/**
 * A number that moves each time the screen regains focus, and not on the first
 * focus — the sources already read once on mount, and a second read straight
 * after it would only double the requests.
 */
export function useFocusRefreshKey(): number {
  const [key, setKey] = useState(0);
  const focusedBefore = useRef(false);
  useFocusEffect(
    useCallback(() => {
      if (focusedBefore.current) setKey((k) => k + 1);
      focusedBefore.current = true;
    }, []),
  );
  return key;
}
