/**
 * Whether this is a touch-first web browser -- a phone's, in practice (#3811).
 *
 * Such a browser shows no prompt before a tab goes, and switching apps suspends
 * the page outright, so the desk browser's `beforeunload` warning never reaches
 * it. Where this is true the seeding screen and the upload indicator say
 * instead, in a plain line, that the upload only runs while the tab is open and
 * in front.
 *
 * Read off the primary pointer, the one input a page can ask about: coarse is
 * a finger. A device app is not a browser tab, and a page with no media
 * queries is treated as a desk, which keeps its own prompt.
 */
import { Platform } from 'react-native';

/** The media query a finger-first primary pointer matches. */
export const COARSE_POINTER_QUERY = '(pointer: coarse)';

interface MediaQueryHost {
  matchMedia?: (_query: string) => { matches: boolean };
}

/** True on a web page whose primary pointer is a finger. */
export function isTouchFirstWeb(): boolean {
  if (Platform.OS !== 'web') return false;
  const host = (globalThis as { window?: MediaQueryHost }).window;
  if (host === undefined || typeof host.matchMedia !== 'function') return false;
  return host.matchMedia(COARSE_POINTER_QUERY).matches;
}
