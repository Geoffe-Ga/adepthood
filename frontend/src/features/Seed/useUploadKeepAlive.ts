/**
 * What a phone browser allows to keep an upload going (#3811).
 *
 * iOS Safari shows no `beforeunload` prompt, and switching apps or tabs
 * suspends the page's JavaScript without any unload event at all: the queue
 * simply stops where it is. A page cannot stop a person leaving, so while the
 * queue sends it does what it can:
 *
 *  - keeps the screen awake ({@link holdScreenAwake}), and asks for that again
 *    when the page comes back to the front, because the browser drops the hold
 *    while it is hidden;
 *  - tells the queue when the page went and when it came back, so a request
 *    the suspension cut off goes once more instead of settling as lost, and the
 *    indicator can say, once, that it paused.
 *
 * Web only: a device app has its own lifecycle (#3780). Armed only while the
 * queue is sending, like the desk browser's close prompt beside it.
 */
import { useEffect } from 'react';
import { Platform } from 'react-native';

import { holdScreenAwake } from './screenWakeLock';

import { noteUploadPageHidden, noteUploadPageShown } from '@/store/useUploadQueueStore';

/** Keep the screen on and follow the page's comings and goings while `isActive`. */
export function useUploadKeepAlive(isActive: boolean): void {
  useEffect(() => {
    if (!isActive || Platform.OS !== 'web') return undefined;
    if (typeof globalThis.window === 'undefined' || typeof globalThis.document === 'undefined') {
      return undefined;
    }
    // Captured, as the close prompt's are, so the cleanup removes what it added.
    const view = globalThis.window;
    const page = globalThis.document;
    const hold = holdScreenAwake();
    const cameBack = (): void => {
      noteUploadPageShown();
      hold.renew();
    };
    const onVisibility = (): void => {
      if (page.visibilityState === 'hidden') noteUploadPageHidden();
      else cameBack();
    };
    page.addEventListener('visibilitychange', onVisibility);
    view.addEventListener('pageshow', cameBack);
    return () => {
      page.removeEventListener('visibilitychange', onVisibility);
      view.removeEventListener('pageshow', cameBack);
      hold.release();
    };
  }, [isActive]);
}
